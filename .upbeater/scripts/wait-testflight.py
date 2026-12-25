# TestFlight の処理完了（processingState が VALID）を待つ。60 秒おき・最大 40 回。.upbeater/testflight.yml から呼ぶ
import base64, json, os, subprocess, sys, time, urllib.parse
def b64(b): return base64.urlsafe_b64encode(b).rstrip(b"=").decode()
def der_to_raw(der):
    i = 2 + (der[1] & 0x7F if der[1] & 0x80 else 0)
    def rd(i):
        n = der[i + 1]; v = der[i + 2:i + 2 + n]; return v.lstrip(b"\0").rjust(32, b"\0"), i + 2 + n
    r, i = rd(i); s, _ = rd(i); return r + s
def token():
    h = b64(json.dumps({"alg": "ES256", "kid": os.environ["KEY_ID"], "typ": "JWT"}).encode())
    p = b64(json.dumps({"iss": os.environ["ISSUER_ID"], "exp": int(time.time()) + 600, "aud": "appstoreconnect-v1"}).encode())
    sig = subprocess.run(["openssl", "dgst", "-sha256", "-sign", os.environ["KEY_PATH"]], input=f"{h}.{p}".encode(), capture_output=True, check=True).stdout
    return f"{h}.{p}.{b64(der_to_raw(sig))}"
def get(path, q):
    # 証明書の扱いが環境の Python に左右されないよう、HTTPS は curl（システムの証明書）で行う
    url = "https://api.appstoreconnect.apple.com" + path + "?" + urllib.parse.urlencode(q)
    r = subprocess.run(["curl", "-fsS", "--max-time", "30", "-H", "Authorization: Bearer " + token(), url], capture_output=True, text=True)
    if r.returncode != 0:
        print("App Store Connect への問い合わせに失敗：", r.stderr.strip()[:300], flush=True)
        raise SystemExit(1)
    return json.loads(r.stdout)
app = get("/v1/apps", {"filter[bundleId]": os.environ["BUNDLE_ID"]})["data"][0]["id"]
def builds():
    return get("/v1/builds", {"filter[app]": app, "filter[version]": os.environ["BUILD_NO"], "limit": "1"}).get("data", [])
# --exists：この番号が送信済みかを 1 回だけ調べる（0＝送信済み、3＝まだ無い、1＝問い合わせの失敗）
if "--exists" in sys.argv[1:]:
    sys.exit(0 if builds() else 3)
for n in range(40):
    d = builds()
    st = d[0]["attributes"]["processingState"] if d else "未反映"
    print(f"{n + 1} 回目：{st}")
    if st == "VALID": print("配信可能になりました"); sys.exit(0)
    if st in ("FAILED", "INVALID"): print("Apple の処理が失敗しました"); sys.exit(1)
    time.sleep(60)
print("時間内に処理が終わりませんでした"); sys.exit(1)
