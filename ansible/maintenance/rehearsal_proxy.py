#!/usr/bin/env python3
"""Temporary HTTPS CONNECT proxy restricted to one isolated rehearsal VM."""

import argparse
import ipaddress
import select
import socket
import socketserver

ALLOWED_SUFFIXES = ('ubuntu.com', 'docker.com', 'docker.io', 'github.com', 'githubusercontent.com', 'ghcr.io', 'nodejs.org', 'npmjs.org', 'cloudflarestorage.com')

class Proxy(socketserver.StreamRequestHandler):
    """Relay only HTTPS CONNECT tunnels from the designated VM."""

    def handle(self):
        if self.client_address[0] != self.server.vm_ip:
            return
        self.connection.settimeout(15)
        line = self.rfile.readline(4096).decode('ascii', errors='replace').strip()
        parts = line.split()
        if len(parts) != 3 or parts[0] != 'CONNECT':
            self.connection.sendall(b'HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n')
            return
        host, sep, port = parts[1].rpartition(':')
        host = host.lower()
        if port != '443' or not sep or not any(host == d or host.endswith('.' + d) for d in ALLOWED_SUFFIXES):
            print('Denied destination:',host,flush=True)
            self.connection.sendall(b'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
            return
        # Bound request headers; never forward plaintext HTTP or proxy credentials.
        for _ in range(100):
            if self.rfile.readline(8192) in (b'\r\n', b'\n', b''):
                break
        else:
            return
        # Reject internal, loopback and link-local DNS results.
        try:
            addresses = [a[4][0] for a in socket.getaddrinfo(host, 443, socket.AF_INET, socket.SOCK_STREAM)]
            address = next(a for a in addresses if ipaddress.ip_address(a).is_global)
            upstream = socket.create_connection((address,443), timeout=15)
        except (OSError, StopIteration):
            self.connection.sendall(b'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
            return
        with upstream:
            self.connection.sendall(b'HTTP/1.1 200 Connection Established\r\n\r\n')
            self.connection.settimeout(None)
            upstream.settimeout(None)
            sockets = [self.connection, upstream]
            while True:
                ready, _, _ = select.select(sockets, [], [], 90)
                if not ready:
                    return
                for source in ready:
                    try:
                        data = source.recv(65536)
                        if not data:
                            return
                        (upstream if source is self.connection else self.connection).sendall(data)
                    except OSError:
                        return

class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--listen', default='10.244.44.1', type=ipaddress.IPv4Address)
    parser.add_argument('--vm-ip', required=True, type=ipaddress.IPv4Address)
    parser.add_argument('--port', default=18080, type=int)
    args = parser.parse_args()
    if not args.listen.is_private or not args.vm_ip.is_private or args.listen == args.vm_ip or not 1024 <= args.port <= 65535:
        parser.error('Use different private IPv4 addresses on the isolated network and an unprivileged port')
    if args.vm_ip not in ipaddress.ip_network(f'{args.listen}/24', strict=False):
        parser.error('The rehearsal VM must share the dedicated /24 network')

    with Server((str(args.listen), args.port), Proxy) as server:
        server.vm_ip = str(args.vm_ip)
        print('VM-only HTTPS CONNECT proxy ready', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == '__main__':
    main()
