"""Public web worker: no cookies, proxies or private-address access."""
import http.client
import ipaddress
import json
import socket
import ssl
import sys
from urllib.parse import quote, urljoin, urlsplit

def public_target(url):
    if not isinstance(url, str) or len(url)>2048: raise ValueError('Invalid URL')
    p=urlsplit(url)
    if p.scheme not in ('http','https') or not p.hostname or p.username or p.password:
        raise ValueError('Only public HTTP(S) URLs without credentials are allowed')
    port=p.port or (443 if p.scheme=='https' else 80)
    if port!=(443 if p.scheme=='https' else 80): raise ValueError('Nonstandard port')
    addresses=socket.getaddrinfo(p.hostname,port,type=socket.SOCK_STREAM)
    if not addresses: raise ValueError('Host not found')
    for a in addresses:
        ip=ipaddress.ip_address(a[4][0])
        if not ip.is_global or ip.is_multicast or ip.is_unspecified or getattr(ip,'ipv4_mapped',None):
            raise ValueError('Private and special addresses are not allowed')
    return p,port,addresses[0]

# Israeli home egress (tiller-il-egress-tunnel); CONNECT-only to public 80/443 on the far side.
IL_EGRESS=('127.0.0.1',18118)

def connect(sockaddr,family,kind,proto,via_il):
    if not via_il:
        sock=socket.socket(family,kind,proto);sock.settimeout(10)
        sock.connect(sockaddr);return sock
    sock=socket.create_connection(IL_EGRESS,timeout=10)
    host=sockaddr[0] if family==socket.AF_INET else '['+sockaddr[0]+']'
    sock.sendall(('CONNECT %s:%d HTTP/1.1\r\nHost: %s:%d\r\n\r\n'%(host,sockaddr[1],host,sockaddr[1])).encode())
    head=b''
    while b'\r\n\r\n' not in head and len(head)<4096:
        chunk=sock.recv(4096)
        if not chunk:break
        head+=chunk
    if not head.startswith((b'HTTP/1.1 200',b'HTTP/1.0 200')):
        sock.close();raise OSError('Israeli egress refused')
    return sock

def fetch_public(url):
    try:return fetch_once(url,False)
    except ValueError as exc:
        # Israeli sites (Cloudflare/WAF) refuse foreign datacenter addresses; retry once from home.
        if str(exc) not in ('Page returned HTTP 403','Page returned HTTP 429','Page returned HTTP 451'):raise
        try:return fetch_once(url,True)
        except OSError:raise exc from None

def fetch_once(url,via_il):
    for _ in range(5):
        p,port,address=public_target(url)
        family,kind,proto,_,sockaddr=address
        conn=http.client.HTTPConnection(p.hostname,port,timeout=10)
        sock=None
        try:
            # Pin validated DNS result; no second resolution on connect.
            sock=connect(sockaddr,family,kind,proto,via_il)
            if p.scheme=='https': sock=ssl.create_default_context().wrap_socket(sock,server_hostname=p.hostname)
            conn.sock=sock
            # Hebrew and other non-ASCII paths arrive unencoded; http.client only sends ASCII.
            path=quote(p.path or '/',safe="/%:@!$&'()*+,;=-._~")+('?'+quote(p.query,safe="/%:@!$&'()*+,;=?-._~") if p.query else '')
            conn.request('GET',path,headers={'Host':p.hostname.encode('idna').decode('ascii'),'User-Agent':'TillerPublicReader/1.0','Accept':'text/html,application/xhtml+xml,text/plain;q=0.9,text/*;q=0.8,application/json;q=0.8','Accept-Encoding':'identity'})
            r=conn.getresponse()
            if r.status in (301,302,303,307,308):
                location=r.getheader('Location')
                if not location: raise ValueError('Missing redirect location')
                url=urljoin(url,location);continue
            if r.status!=200: raise ValueError('Page returned HTTP '+str(r.status))
            content_type=r.getheader('Content-Type','').lower()
            if not (content_type.startswith('text/') or any(t in content_type for t in ('application/xhtml+xml','application/json','application/xml','+xml','+json','application/x-yaml','application/yaml'))):
                raise ValueError('Reader accepts HTML and text, not downloads')
            if r.getheader('Content-Encoding','identity') not in ('identity',''): raise ValueError('Unsupported encoding')
            body=r.read(6_000_001)
            if len(body)>6_000_000: raise ValueError('Page exceeds 6 MB')
            return url,body.decode('utf-8',errors='replace'),content_type
        finally:
            conn.close()
            if sock:sock.close()
    raise ValueError('Too many redirects')

def run(data):
    if data.get('action')=='search':
        query=data.get('query')
        if not isinstance(query,str) or not 1<=len(query.strip())<=500: raise ValueError('Query must be 1–500 characters')
        # Keyless chain (parallel -> firecrawl -> exa -> keenable -> ddgs) with failover, hedging and a
        # circuit breaker kept in this broker's private /tmp; ddgs alone failed most calls from this host.
        import webchain
        found=webchain.search(query,5)
        if not found.get('success'): raise ValueError('No search results right now; try different words' if 'No results' in found.get('error','') else 'Web search is unavailable right now; try again shortly')
        results=[]
        for hit in found['results']:
            url=hit.get('url','')
            try: public_target(url)
            except (ValueError,OSError): continue
            results.append({'title':str(hit.get('title',''))[:300],'url':url,'description':str(hit.get('description',''))[:2000]})
        return {'results':results,'untrusted_content':True}
    if data.get('action')=='read':
        url,html,kind=fetch_public(data.get('url'))
        if not any(t in kind for t in ('text/html','application/xhtml+xml')): content=html  # markdown, plain, csv, json...
        else:
            import trafilatura
            content=trafilatura.extract(html,url=url,include_links=True,include_tables=True,output_format='markdown') or ''
        if not content: raise ValueError('No readable text; page may require JavaScript or login')
        return {'url':url,'content':content[:24000],'truncated':len(content)>24000,'untrusted_content':True}
    raise ValueError('Choose search or read')

if __name__=='__main__':
    try: print(json.dumps(run(json.load(sys.stdin)),ensure_ascii=False))
    except Exception as exc:
        message=str(exc) if isinstance(exc,ValueError) else 'Public web request failed; try again later'
        print(json.dumps({'error':message[:250]}))
    # Hedged search threads may still be in flight; never let one hold the worker open.
    sys.stdout.flush();import os;os._exit(0)
