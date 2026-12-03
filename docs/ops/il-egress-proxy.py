"""Israeli egress for the private web reader: CONNECT-only, public addresses, ports 80/443.

Runs on the laptop (home ISP). tiller-il-egress-tunnel forwards VPS 127.0.0.1:18118 here, and
private-web-worker.py retries through it only when a site refuses the VPS address. It never
reaches the home LAN, loopback or any other port, so the VPS gains no path into the house.
"""
import asyncio
import ipaddress
import socket

LISTEN = ('127.0.0.1', 18118)
MAX_TUNNELS = 16
IDLE = 60
slots = asyncio.Semaphore(MAX_TUNNELS)

def allowed(host, port):
    if port not in (80, 443):
        raise ValueError('port')
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if not ip.is_global or ip.is_multicast or getattr(ip, 'ipv4_mapped', None):
            raise ValueError('address')
    return infos[0][4][0]

async def pipe(reader, writer):
    try:
        while data := await asyncio.wait_for(reader.read(65536), IDLE):
            writer.write(data)
            await writer.drain()
    except (asyncio.TimeoutError, ConnectionError, OSError):
        pass
    finally:
        writer.close()

async def handle(reader, writer):
    async with slots:
        try:
            head = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 10)
            method, target, _ = head.split(b'\r\n', 1)[0].decode('latin-1').split(' ', 2)
            host, _, port = target.rpartition(':')
            if method != 'CONNECT' or not host:
                raise ValueError('method')
            address = await asyncio.get_running_loop().run_in_executor(None, allowed, host.strip('[]'), int(port))
            upstream_reader, upstream_writer = await asyncio.wait_for(asyncio.open_connection(address, int(port)), 10)
        except Exception:
            writer.write(b'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
            await writer.drain()
            writer.close()
            return
        writer.write(b'HTTP/1.1 200 Connection established\r\n\r\n')
        await writer.drain()
        await asyncio.gather(pipe(reader, upstream_writer), pipe(upstream_reader, writer))

async def main():
    server = await asyncio.start_server(handle, *LISTEN)
    async with server:
        await server.serve_forever()

if __name__ == '__main__':
    asyncio.run(main())
