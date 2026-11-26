# -*- coding: utf-8 -*-
r"""
deploy.py —— 把扩展部署到浏览器实际加载的目录

背景：用「加载已解压的扩展程序」安装本扩展时，浏览器加载的可能是源码目录，
也可能是另一处副本。只改源码而不跑本脚本，那边永远是旧版本
（判据：扩展弹窗顶栏的版本号）。

目标路径自动从浏览器 Preferences 探测（location=4 的解压扩展），
探测不到再用环境变量 VSD_DEPLOY_DIR 指定的兜底路径。

用法:
    python tools/deploy.py                      # 自动探测 + 备份
    python tools/deploy.py --no-backup
    python tools/deploy.py "<自定义目标>"
    VSD_DEPLOY_DIR="<目标>" python tools/deploy.py
"""
import json
import os
import shutil
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# 兜底目录（可选）：不设置就走自动探测
FALLBACK = os.environ.get("VSD_DEPLOY_DIR", "")

PROFILE_ROOTS = [
    r"G:\360\360ChromeX\Chrome\User Data",
    r"E:\360\360ChromeX\Chrome\User Data",
    r"D:\360\360ChromeX\Chrome\User Data",
    os.path.join(os.environ.get("LOCALAPPDATA", ""), "360ChromeX", "Chrome", "User Data"),
    os.path.join(os.environ.get("LOCALAPPDATA", ""), "360Chrome", "Chrome", "User Data"),
]


def detect_targets():
    """在 360 各 profile 的 Preferences 里找 location=4 的解压扩展（可能不止一条）"""
    found = []
    for root in PROFILE_ROOTS:
        if not root or not os.path.isdir(root):
            continue
        for prof in os.listdir(root):
            pd = os.path.join(root, prof)
            if not os.path.isdir(pd):
                continue
            cands = [os.path.join(pd, "Preferences")]
            try:
                cands += [os.path.join(pd, e, "Preferences")
                          for e in os.listdir(pd) if os.path.isdir(os.path.join(pd, e))]
            except Exception:
                pass
            for p in cands:
                if not os.path.exists(p):
                    continue
                try:
                    d = json.load(open(p, encoding="utf-8", errors="ignore"))
                except Exception:
                    continue
                st = ((d.get("extensions") or {}).get("settings") or {})
                for _eid, v in st.items():
                    if v.get("location") != 4:
                        continue
                    pth = str(v.get("path") or "").rstrip("\\/")
                    if pth.lower().endswith("vs-downloader"):
                        found.append(pth)
    return found


def norm(p):
    return os.path.normcase(os.path.normpath(os.path.abspath(p)))


def runtime_files(root):
    """扩展运行时文件 = manifest.json + src/**（README/docs/tools 不进包）"""
    out = ["manifest.json"]
    for dp, _dns, fns in os.walk(os.path.join(root, "src")):
        for f in fns:
            if f.endswith(".pyc"):
                continue
            full = os.path.join(dp, f)
            out.append(os.path.relpath(full, root).replace(os.sep, "/"))
    return sorted(out)


def read_all(root, rels):
    return {r: open(os.path.join(root, r.replace("/", os.sep)), "rb").read() for r in rels}


def main():
    argv = sys.argv[1:]
    no_backup = "--no-backup" in argv
    args = [a for a in argv if a != "--no-backup"]

    src_norm = norm(ROOT)
    if args:
        cands = [args[0]]
        how = "命令行指定"
    else:
        cands = detect_targets()
        how = "自动探测（360 Preferences）"
        if not cands:
            cands = [FALLBACK]
            how = "兜底常量"

    # 扩展可能直接从源码目录加载（用户手动加载过 J:\ 源码）——
    # 这种情况没有"部署"可言，别把源码复制到自己身上（会 WinError 32）
    cands = [c for c in cands if norm(c) != src_norm]
    if not cands:
        mf = json.load(open(os.path.join(ROOT, "manifest.json"), encoding="utf-8"))
        print("扩展当前就是从源码目录加载的（%s）" % ROOT)
        print("无需部署，360 扩展管理页点「刷新」即可生效。")
        print("当前版本: v%s (%s)" % (mf.get("version"), mf.get("name")))
        return

    target = cands[0]
    print("部署来源:", how)
    print("目标    :", target)
    if not os.path.isdir(target):
        print("x 目标不存在或不可访问（注意中文目录名逐字拼写）")
        sys.exit(1)

    rt = runtime_files(ROOT)

    if not no_backup:
        bak = os.path.join(os.path.dirname(ROOT), "_deploy_backup",
                           time.strftime("%Y%m%d-%H%M%S"))
        try:
            shutil.copytree(target, bak)
            print("备份    :", bak)
        except Exception as e:
            print("备份失败（继续部署）:", e)

    n = 0
    for rel in rt:
        s = os.path.join(ROOT, rel.replace("/", os.sep))
        d = os.path.join(target, rel.replace("/", os.sep))
        os.makedirs(os.path.dirname(d), exist_ok=True)
        shutil.copy2(s, d)
        n += 1
    print("复制    : %d 个文件" % n)

    stale = sorted(r for r in read_all(target, runtime_files(target))
                   if r not in set(rt))
    for rel in stale:
        try:
            os.remove(os.path.join(target, rel.replace("/", os.sep)))
            print("  删除残留:", rel)
        except Exception:
            pass

    mf = json.load(open(os.path.join(target, "manifest.json"), encoding="utf-8"))
    a = read_all(ROOT, rt)
    b = read_all(target, rt)
    diff = [r for r in rt if a[r] != b[r]]

    print("")
    print("目标版本 : v%s (%s)" % (mf.get("version"), mf.get("name")))
    print("字节校验 : %d/%d 一致%s" % (
        len(rt) - len(diff), len(rt),
        ("  差异: " + ", ".join(diff)) if diff else ""))
    print("")
    print("OK 部署完成。到 360 扩展管理页点「刷新」（保险：移除 -> 加载已解压的扩展程序），")
    print("   点开插件确认顶栏版本号 = v%s。" % mf.get("version"))
    sys.exit(1 if diff else 0)


main()
