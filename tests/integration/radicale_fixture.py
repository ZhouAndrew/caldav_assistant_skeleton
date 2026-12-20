#!/usr/bin/env python3
"""Run the real Radicale provider regression on a disposable loopback server.
Requires Radicale in the current Python environment; never touches real calendars.
"""
import base64
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import urllib.error

AUTH = "Basic " + base64.b64encode(b"planner-test:isolated-test-only").decode()
def request(url, method, body=None, headers=None):
    req = urllib.request.Request(url, data=body, method=method, headers={"Authorization": AUTH, **(headers or {})})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=5) as res:
            return res.status, res.read(), res.headers
    except urllib.error.HTTPError as res:
        return res.code, res.read(), res.headers

def main():
    with tempfile.TemporaryDirectory(prefix="planner-radicale-") as td:
        root=Path(td)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1",0))
            port=sock.getsockname()[1]
        (root/"users").write_text("planner-test:isolated-test-only\n")
        (root/"config").write_text(f"""[server]
hosts = 127.0.0.1:{port}
[auth]
type = htpasswd
htpasswd_filename = {root/'users'}
htpasswd_encryption = plain
[rights]
type = owner_only
[storage]
filesystem_folder = {root/'collections'}
""")
        url=f"http://127.0.0.1:{port}/planner-test/"
        with open(root/"radicale.log", "w+") as log:
            proc=subprocess.Popen([sys.executable,"-m","radicale","-C",str(root/"config")],stdout=log,stderr=log)
            try:
                for _ in range(60):
                    if proc.poll() is not None: raise RuntimeError("Radicale startup failed")
                    try:
                        status,_,_=request(url,"PROPFIND",headers={"Depth":"0"})
                        if status==207: break
                    except (OSError,urllib.error.URLError): pass
                    time.sleep(.2)
                else: raise RuntimeError("Radicale not ready")
                for calendar, name, component in [("tasks","Tasks","VTODO"),("plan","Plan","VEVENT")]:
                    body=f'''<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop><D:displayname>{name}</D:displayname><C:supported-calendar-component-set><C:comp name="{component}"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>'''.encode()
                    status,content,_=request(url+calendar+"/","MKCALENDAR",body,{"Content-Type":"application/xml"})
                    assert status==201,(status,content)
                print("Real Radicale fixture ready:",url,flush=True)
                cmd=["node","--test",str(Path(__file__).resolve().parents[1]/"order-attention.mjs")]
                env={**os.environ,"PLANNER_TEST_DAV":url,"PLANNER_TEST_DAV_AUTH":AUTH}
                subprocess.run(cmd,env=env,check=True,timeout=180)
            except BaseException:
                log.flush();log.seek(0);print(log.read()[-8000:],file=sys.stderr);raise
            finally:
                proc.terminate()
                try: proc.wait(timeout=8)
                except subprocess.TimeoutExpired: proc.kill();proc.wait()
if __name__=="__main__": main()
