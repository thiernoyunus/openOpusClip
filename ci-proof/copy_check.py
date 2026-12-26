import ast, hashlib, os, shutil, subprocess, sys, time
src = open("app.py", encoding="utf-8").read()
fn = next(n for n in ast.parse(src).body if getattr(n, "name", "") == "_copy_local_file")
exec(compile(ast.Module([fn], []), "app.py", "exec"))
home = os.path.expanduser("~/copy test 日本"); os.makedirs(home)
subprocess.run(["hdiutil", "create", "-size", "200m", "-fs", "ExFAT", "-volname", "DISQUE", "-attach", home + "/d.dmg"], check=True)
f = "/Volumes/DISQUE/clip é 日本.mp4"; open(f, "wb").write(os.urandom(100 << 20)); dest = home + "/copy.mp4"
r = subprocess.run(["/bin/cp", "-c", f, home + "/x.mp4"], capture_output=True, text=True); print("cp -c alone:", r.returncode, r.stderr)
t = time.time(); _copy_local_file(f, dest); print("copy", round(time.time() - t, 2), "s")
assert open(f, "rb").read() == open(dest, "rb").read(); os.remove(dest)
# From this disk: still an instant copy.
g = home + "/big.mp4"; open(g, "wb").write(os.urandom(500 << 20))
t = time.time(); _copy_local_file(g, dest); print("same disk", round(time.time() - t, 3), "s")
os.chflags(g, 0x2); os.remove(dest); _copy_local_file(g, dest); os.remove(dest); print("locked file OK")
