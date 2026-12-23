#!/usr/bin/env python3
"""Exercise the OpenWebUI connection to the deployed gateway in the disposable VM."""

import argparse
import json
import socket
import ssl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

MODEL = 'rehearsal:latest'
UI_MODEL = f'lab.{MODEL}'
ANSWER = 'Rehearsal gateway connection OK.'


class MockOllama(BaseHTTPRequestHandler):
    """Provide only synthetic model metadata and a deterministic generation stream."""

    def log_message(self, *_):
        pass

    def do_GET(self):
        values = {
            '/api/version': {'version': '0.20.5'},
            '/api/tags': {'models': [{'name': MODEL, 'size': 1}]},
            '/api/ps': {'models': []},
        }
        if self.path not in values:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(json.dumps(values[self.path]).encode())

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if self.path != '/api/chat' or request.get('model') != MODEL:
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header('Content-Type', 'application/x-ndjson')
        self.end_headers()
        for record in [
            {'message': {'content': ANSWER}, 'done': False},
            {'message': {'content': ''}, 'done': True, 'done_reason': 'stop',
             'prompt_eval_count': 7, 'eval_count': 5, 'eval_duration': 100000000},
        ]:
            self.wfile.write((json.dumps(record) + '\n').encode())


def request(url, body=None, token=None, context=None, stream=False):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = f'Bearer {token}'
    data = None if body is None else json.dumps(body).encode()
    with urlopen(Request(url, data=data, headers=headers), context=context, timeout=30) as response:
        raw = response.read().decode()
        return raw if stream else json.loads(raw)


def smoke(args):
    settings = json.loads(args.admin_vars.read_text())
    gateway_token = args.token_file.read_text().strip()
    ca = ssl.create_default_context(cafile=str(args.ca_file))
    gateway = args.gateway.rstrip('/')
    ui = 'http://127.0.0.1:8080'

    # Verify both TLS and authentication on the gateway's actual deployed listener.
    try:
        request(f'{gateway}/models', context=ca)
        raise AssertionError('Unauthenticated model inventory was accepted')
    except HTTPError as error:
        assert error.code == 401
    assert any(model['id'] == MODEL for model in request(f'{gateway}/models', token=gateway_token, context=ca)['data'])

    admin = request(f'{ui}/api/v1/auths/signin', {
        'email': settings['openwebui_admin_email'], 'password': settings['openwebui_admin_password'],
    })['token']
    original = request(f'{ui}/openai/config', token=admin)

    # Preserve the VM's prior provider configuration, and avoid contacting cloud services.
    try:
        verified = request(f'{ui}/openai/verify', {'url': gateway, 'key': gateway_token, 'config': {}}, token=admin)
        assert any(model['id'] == MODEL for model in verified['data'])
        request(f'{ui}/openai/config/update', {
            'ENABLE_OPENAI_API': True,
            'OPENAI_API_BASE_URLS': [gateway],
            'OPENAI_API_KEYS': [gateway_token],
            'OPENAI_API_CONFIGS': {'0': {'enable': True, 'prefix_id': 'lab'}},
        }, token=admin)
        # OpenWebUI adds the prefix on discovery and removes it before forwarding chat.
        inventory = request(f'{ui}/openai/models', token=admin)['data']
        assert any(model['id'] == UI_MODEL for model in inventory)

        payload = {'model': UI_MODEL, 'messages': [{'role': 'user', 'content': 'Synthetic rehearsal'}]}
        completion = request(f'{ui}/openai/chat/completions', payload, token=admin)
        assert completion['choices'][0]['message']['content'] == ANSWER
        stream = request(f'{ui}/openai/chat/completions', {**payload, 'stream': True}, token=admin, stream=True)
        assert ANSWER in stream and '[DONE]' in stream
        print('OpenWebUI: authenticated HTTPS verification, model inventory, JSON and SSE passed')
    finally:
        request(f'{ui}/openai/config/update', original, token=admin)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--serve', action='store_true')
    parser.add_argument('--gateway', default='https://10.244.44.82:3000/v1')
    parser.add_argument('--admin-vars', type=Path, default=Path('/root/rehearsal-vars.json'))
    parser.add_argument('--token-file', type=Path, default=Path('/etc/ai-lab/credentials/backend-api-key'))
    parser.add_argument('--ca-file', type=Path, default=Path('/etc/ai-lab/tls/ca.crt'))
    args = parser.parse_args()
    if socket.gethostname() != 'ai-lab-44-vm':
        parser.error('This script is reserved for the disposable rehearsal VM')
    if args.serve:
        ThreadingHTTPServer(('127.0.0.1', 18114), MockOllama).serve_forever()
    else:
        smoke(args)


if __name__ == '__main__':
    main()
