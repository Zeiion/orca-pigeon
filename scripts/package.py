"""Build a native macOS plugin from the Makefile's distribution file list."""

import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def build():
    env = os.environ.copy()
    target_dir = Path(env["CARGO_TARGET_DIR"]).resolve()
    paths = {
        Path.home(): "/build/home",
        Path(os.getenv("TMPDIR", "/tmp")).resolve(): "/build/tmp",
        Path(os.getenv("CARGO_HOME", Path.home() / ".cargo")).resolve(): "/cargo",
        Path.cwd(): "/src/pigeon",
        target_dir: "/build/target",
    }
    custom_flags = env.get("CARGO_ENCODED_RUSTFLAGS")
    rustflags = custom_flags.split("\x1f") if custom_flags else shlex.split(env.get("RUSTFLAGS", ""))
    rustflags.extend(f"--remap-path-prefix={path}={alias}" for path, alias in paths.items())
    env["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join(rustflags)
    env["CC_SHELL_ESCAPED_FLAGS"] = "1"
    cflags = shlex.split(env.get("CFLAGS", ""))
    env["CFLAGS"] = shlex.join(cflags + [f"-ffile-prefix-map={p}={a}" for p, a in paths.items()])
    env["CARGO_PROFILE_RELEASE_STRIP"] = "symbols"
    report = subprocess.check_output(
        ["cargo", "build", "--release", "--locked", "--message-format=json-render-diagnostics"],
        env=env, text=True,
    )
    for artifact in map(json.loads, report.splitlines()):
        if (artifact["reason"] == "compiler-artifact" and artifact["target"]["name"] == "pigeon"
                and artifact["executable"]):
            return Path(artifact["executable"])
    raise ValueError("Cargo returned no Pigeon executable")


def copy(source, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, destination)


def notices(stage, target):
    meta = json.loads(output("cargo", "metadata", "--format-version=1", "--filter-platform", target, "--locked"))
    tree = output("cargo", "tree", "--target", target, "--locked", "--edges", "normal,no-proc-macro",
                  "--prefix", "none", "--format", "{p}")
    linked = {tuple(line.split()[:2]) for line in tree.splitlines()}
    packages = sorted(meta["packages"], key=lambda p: (p["name"], p["version"]))
    index = ["Third-party software in the Pigeon receiver", "", target, ""]
    for pkg in packages:
        name, version = pkg["name"], pkg["version"]
        if (name, "v" + version) not in linked or pkg["id"] == meta["resolve"]["root"]:
            continue
        root = Path(pkg["manifest_path"]).parent
        folder = stage / "licenses" / f"{name}-{version}"
        files = [p for p in root.iterdir() if p.is_file() and
                 p.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "UNLICENSE", "NOTICE", "COPYRIGHT"))]
        if pkg["license_file"]:
            files.append(root / pkg["license_file"])
        if name == "ring":
            files.extend(root.glob("src/polyfill/once_cell/LICENSE*"))
            files.append(root / "third_party/fiat/LICENSE")
        # The published SDK crate declares Apache-2.0 but omits its workspace LICENSE.md.
        if name == "a2a-lf" and not files:
            copy(Path("licenses/a2a-rs-LICENSE.md"), folder / "LICENSE.md")
        elif not files:
            raise ValueError(f"Missing upstream license for {name} {version}")
        for source in files:
            copy(source, folder / source.relative_to(root))
        index.append(f"{name} {version}   |   {pkg['license'] or pkg['license_file']}   |   licenses/{folder.name}/")
        if name == "libsqlite3-sys":
            header = (root / "sqlite3/sqlite3.h").read_text()
            sqlite_version = re.search(r'#define SQLITE_VERSION\s+"([\d.]+)"', header)[1]
            (folder / "SQLite-NOTICE").write_text(header[:header.index("\n****")] + "\n*/\n")
            index.append(f"SQLite {sqlite_version}   |   Public domain   |   licenses/{folder.name}/SQLite-NOTICE")
    sysroot = Path(output("rustc", "--print", "sysroot")) / "share/doc/rust"
    for file in ("COPYRIGHT-library.html", "licenses/MIT.txt", "licenses/Apache-2.0.txt"):
        copy(sysroot / file, stage / "licenses/rust-std" / file)
    index.append(f"Rust standard library ({output('rustc', '--version')})   |   licenses/rust-std/COPYRIGHT-library.html")
    (stage / "THIRD-PARTY-NOTICES.txt").write_text("\n".join(index) + "\n")


def archive(stage, path, receiver_only=False):
    files = sorted(p.relative_to(stage).as_posix() for p in stage.rglob("*") if p.is_file())
    if receiver_only:
        files = [name for name in files if name.startswith("licenses/") or name in
                 ("bin/pigeon", "LICENSE", "THIRD-PARTY-NOTICES.txt")]
    with zipfile.ZipFile(path, "w") as bundle:
        for name in files:
            entry = zipfile.ZipInfo("Pigeon/" + name, date_time=(2000, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = (0o100755 if name == "bin/pigeon" else 0o100644) << 16
            bundle.writestr(entry, (stage / name).read_bytes(), compress_type=zipfile.ZIP_STORED)

    credential = re.compile(
        rb"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----\r?\n[A-Za-z0-9+/=]{24}"
        rb"|#invite=[a-f0-9]{32}|ghp_[a-zA-Z0-9]{36}|github_pat_[a-zA-Z0-9_]{22,}"
    )
    local = [b"/Users/", b"/var/folders/", os.fsencode(Path.home()) + b"/", os.fsencode(Path.cwd()) + b"/"]
    with zipfile.ZipFile(path) as bundle:
        if bundle.namelist() != ["Pigeon/" + name for name in files]:
            raise ValueError("ZIP contents do not match the staged files")
        if (bundle.getinfo("Pigeon/bin/pigeon").external_attr >> 16) & 0o777 != 0o755:
            raise ValueError("Packaged receiver needs executable permissions")
        for name in files:
            data = bundle.read("Pigeon/" + name)
            if data != (stage / name).read_bytes():
                raise ValueError(f"File changed while packaging: {name}")
            if any(token in data for token in local) or credential.search(data) or data.startswith(b"SQLite format 3\0"):
                raise ValueError(f"Local path, credential or database in {name}")


def main():
    destination = Path(sys.argv[1]).absolute()
    target = output("rustc", "--print", "host-tuple")
    if not target.endswith("-apple-darwin"):
        raise ValueError(f"The macOS package requires a Darwin toolchain (found {target})")
    if destination.is_symlink() or (destination.exists() and not destination.is_dir()):
        raise ValueError(f"Package output must be a directory: {destination}")
    if destination.is_dir() and any(destination.iterdir()) and not (
        (destination / "bin/pigeon").is_file() and (destination / "orca-plugin.json").is_file()
        and json.loads((destination / "orca-plugin.json").read_text()).get("id") == "pigeon"
        and not (destination / ".git").exists() and not (destination / "Cargo.toml").exists()
    ):
        raise ValueError(f"Choose a new destination or an existing Pigeon release directory: {destination}")
    binary = build()
    arch = output("lipo", "-archs", binary)
    if {"arm64": "aarch64", "x86_64": "x86_64"}.get(arch) != target.split("-")[0]:
        raise ValueError(f"Receiver architecture {arch} does not match {target}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        stage = Path(temp) / destination.name
        for name in sys.argv[2:]:
            copy(Path(name), stage / name)
        copy(binary, stage / "bin/pigeon")
        (stage / "bin/pigeon").chmod(0o755)
        notices(stage, target)
        subprocess.run(["orca", "plugin", "validate", stage], check=True)
        path = stage.with_name(f"{stage.name}-macOS-{arch}.zip")
        archive(stage, path)
        # Pin this independent archive in the downloader before building the offline plugin ZIP.
        receiver_zip = stage.with_name(f"Pigeon-receiver-macOS-{arch}.zip")
        archive(stage, receiver_zip, receiver_only=True)
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        checksum = path.with_name(path.name + ".sha256")
        checksum.write_text(f"{digest}  {path.name}\n")
        previous = Path(temp) / ".previous"
        if destination.exists():
            destination.rename(previous)
        try:
            stage.rename(destination)
        except OSError:
            if previous.exists():
                previous.rename(destination)
            raise
        published = destination.parent / path.name
        path.replace(published)
        checksum.replace(destination.parent / checksum.name)
        receiver_zip.replace(destination.parent / receiver_zip.name)
        print(f"Created {published}\nSHA-256 {digest}")


if __name__ == "__main__":
    main()
