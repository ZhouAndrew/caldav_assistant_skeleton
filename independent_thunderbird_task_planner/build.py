from pathlib import Path
from datetime import datetime, timezone
import hashlib, json, uuid, zipfile
root=Path(__file__).resolve().parent
src=root/'src'
manifest=json.loads((src/'manifest.json').read_text())
build_id=datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'-'+uuid.uuid4().hex
(src/'build-info.json').write_text(json.dumps({'version':manifest['version'],'buildId':build_id})+'\n')
dist=root/'dist';dist.mkdir(exist_ok=True)
target=dist/f"thunderbird-task-planner-{manifest['version']}-{build_id}.xpi"
with zipfile.ZipFile(target,'w',zipfile.ZIP_DEFLATED) as z:
 for path in [src/'manifest.json',src/'build-info.json',*(p for d in ['api','application','generated','ui'] for p in sorted((src/d).rglob('*')) if p.is_file())]:
  z.write(path,path.relative_to(src))
with zipfile.ZipFile(target) as z:
 assert z.testzip() is None
 assert json.loads(z.read('manifest.json'))['version']==manifest['version']
 assert all((src/name).read_bytes()==z.read(name) for name in z.namelist())
print(target)
print('SHA256 '+hashlib.sha256(target.read_bytes()).hexdigest())
