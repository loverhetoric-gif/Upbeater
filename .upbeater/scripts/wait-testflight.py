# TestFlight の処理完了（processingState が VALID）を待つ。60 秒おき・最大 40 回。.upbeater/testflight.yml から呼ぶ
import base64, json, os, subprocess, sys, time, urllib.parse, urllib.request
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
    req = urllib.request.Request("https://api.appstoreconnect.apple.com" + path + "?" + urllib.parse.urlencode(q), headers={"Authorization": "Bearer " + token()})
    return json.load(urllib.request.urlopen(req, timeout=30))
app = get("/v1/apps", {"filter[bundleId]": os.environ["BUNDLE_ID"]})["data"][0]["id"]
for n in range(40):
    d = get("/v1/builds", {"filter[app]": app, "filter[version]": os.environ["BUILD_NO"], "limit": "1"}).get("data", [])
    st = d[0]["attributes"]["processingState"] if d else "未反映"
    print(f"{n + 1} 回目：{st}")
    if st == "VALID": print("配信可能になりました"); sys.exit(0)
    if st in ("FAILED", "INVALID"): print("Apple の処理が失敗しました"); sys.exit(1)
    time.sleep(60)
print("時間内に処理が終わりませんでした"); sys.exit(1)
