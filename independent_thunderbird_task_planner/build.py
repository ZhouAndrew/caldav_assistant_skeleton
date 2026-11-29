"""Build the isolated Thunderbird add-on from compiled sources."""
import hashlib
import json
import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path

root = Path(__file__).resolve().parent
manifest = json.loads((root / "manifest.json").read_text())
build_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid.uuid4().hex
paths = sorted(path for directory in ("api", "application", "generated", "ui")
               for path in (root / directory).rglob("*") if path.is_file())
if not (root / "generated" / "planner.js").is_file():
    raise SystemExit("Run npm run build before packaging.")
destination = root / "dist"
destination.mkdir(exist_ok=True)
target = destination / f"thunderbird-task-planner-{manifest['version']}-{build_id}.xpi"
with zipfile.ZipFile(target, "x", zipfile.ZIP_DEFLATED) as archive:
    archive.write(root / "manifest.json", "manifest.json")
    for source in paths:
        archive.write(source, source.relative_to(root))
    archive.writestr("build-info.json", json.dumps({"buildId": build_id, "version": manifest["version"]}))
checksum = hashlib.sha256(target.read_bytes()).hexdigest()
(Path(str(target) + ".sha256")).write_text(f"{checksum}  {target.name}\n")
print(target)
print(checksum)
