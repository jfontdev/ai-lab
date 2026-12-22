#!/usr/bin/env python3
"""Warm a configured local model at boot, with bounded HTTP requests."""

import json
import os
import time
from urllib.error import URLError
from urllib.request import Request, urlopen


def request_json(url, payload=None, timeout=5):
    """Return the JSON response, raising on HTTP or application errors."""
    data = None if payload is None else json.dumps(payload).encode('utf-8')
    request = Request(url, data=data, headers={'Content-Type': 'application/json'})

    with urlopen(request, timeout=timeout) as response:
        result = json.load(response)

    if result.get('error'):
        raise RuntimeError('Ollama returned an application error')

    return result


def main():
    """Wait for the API, check residency and request a minimal generation."""
    base_url = os.environ['OLLAMA_API_URL'].rstrip('/')
    model = os.environ['OLLAMA_WARMUP_MODEL']

    for attempt in range(30):
        try:
            request_json(f'{base_url}/api/version', timeout=2)
            break
        except (URLError, TimeoutError):
            if attempt == 29:
                raise
            time.sleep(2)

    residents = request_json(f'{base_url}/api/ps')['models']
    if residents:
        print('Warmup skipped because a model is already resident.')
        return

    inventory = request_json(f'{base_url}/api/tags')['models']
    if not any(item['name'] == model for item in inventory):
        print('Warmup skipped because the configured model is not installed.')
        return

    result = request_json(f'{base_url}/api/generate', {
        'model': model,
        'prompt': 'OK',
        'stream': False,
        'options': {'num_predict': 1},
    }, timeout=180)

    if result.get('done') is not True:
        raise RuntimeError('Ollama warmup did not complete')

    print('Ollama warmup completed.')


if __name__ == '__main__':
    main()
