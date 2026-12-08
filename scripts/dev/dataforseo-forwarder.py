# Local forwarder for DataForSEO, for sandboxes where workerd cannot reach the
# internet through an HTTPS proxy. Run it, then set DATAFORSEO_DEV_ORIGIN=http://127.0.0.1:8899
# in .env.local. Python reads HTTPS_PROXY itself. Logs each call to /tmp/dataforseo-forwarder.log.
import http.server, urllib.request, sys
class H(http.server.BaseHTTPRequestHandler):
    def _go(self):
        n=int(self.headers.get('Content-Length') or 0); body=self.rfile.read(n) if n else None
        hdr={k:v for k,v in self.headers.items() if k.lower() in('authorization','content-type','accept')}
        req=urllib.request.Request('https://api.dataforseo.com'+self.path,data=body,headers=hdr,method=self.command)
        try:
            r=urllib.request.urlopen(req,timeout=120); code=r.status; data=r.read(); ct=r.headers.get('Content-Type','application/json')
        except urllib.error.HTTPError as e:
            code=e.code; data=e.read(); ct='application/json'
        self.send_response(code); self.send_header('Content-Type',ct); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data)
        with open('/tmp/dataforseo-forwarder.log','a') as f: f.write(f"{self.command} {self.path} {code}\n")
    do_GET=_go; do_POST=_go
    def log_message(self,*a): pass
http.server.ThreadingHTTPServer(('127.0.0.1',8899),H).serve_forever()
