"""Sign a Wear OS installation into a dedicated Dispatch Web conversation."""

import argparse
import getpass
import http.client
import http.cookies
import json
import subprocess
import sys
import time
import urllib.parse
import uuid


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("serial", help="ADB transport name of the paired watch")
    parser.add_argument("origin", help="Root HTTPS URL of Dispatch Web")
    parser.add_argument("username")
    parser.add_argument("agent", help="Installed agent ID")
    parser.add_argument("--chat", help="Resume an existing private conversation ID")
    parser.add_argument("--gateway", help="Trusted HTTPS reverse proxy for cellular access")
    parser.add_argument("--password-stdin", action="store_true")
    args = parser.parse_args()

    def parse_origin(value):
        url = urllib.parse.urlsplit(value)
        if (url.scheme != "https" or not url.hostname or url.username is not None
                or url.path not in ("", "/") or url.query or url.fragment):
            parser.error("Use an HTTPS origin without a path or credentials.")
        return url

    url = parse_origin(args.origin)
    gateway = parse_origin(args.gateway) if args.gateway else None
    origin = "https://" + url.netloc

    def shell(*command, data=b""):
        return subprocess.run(["adb", "-s", args.serial, "shell", "-T", *command],
                              input=data, stdout=subprocess.PIPE, check=True).stdout.decode().strip()

    if "feature:android.hardware.type.watch" not in shell("pm", "list", "features").splitlines():
        parser.error("Select the Wear OS device.")
    uri = "content://ai.dispatchlabs.wear.setup/session"
    if "receipt" not in shell("content", "call", "--uri", uri, "--method", "receipt"):
        parser.error("Install Dispatch Voice on the watch first.")

    password = sys.stdin.readline().rstrip("\r\n") if args.password_stdin else getpass.getpass()
    web = http.client.HTTPSConnection(url.hostname, url.port, timeout=20)
    headers = {"Origin": origin, "Content-Type": "application/x-www-form-urlencoded"}
    web.request("POST", "/login", urllib.parse.urlencode(dict(username=args.username, password=password)), headers)
    response = web.getresponse()
    response.read()
    cookies = http.cookies.SimpleCookie(response.getheader("Set-Cookie", ""))
    token = cookies.get("__Host-dispatch_session")
    if response.status != 303 or not token or not token["secure"]:
        sys.exit(f"Dispatch Web did not issue a secure session (HTTP {response.status}).")
    headers = {"Origin": origin, "Cookie": token.OutputString(attrs=[]), "Content-Type": "application/json"}

    def request(path, body=None):
        web.request("GET" if body is None else "POST", path,
                    None if body is None else json.dumps(body), headers)
        result = web.getresponse()
        if not 200 <= result.status < 300:
            result.read()
            sys.exit(f"Dispatch Web request failed (HTTP {result.status}).")
        return json.loads(result.read())

    try:
        me = request("/api/me")
        if me.get("handle") != args.username:
            sys.exit("The authenticated account does not match.")
        agent = next((a for a in request("/api/agents") if a["id"] == args.agent), None)
        if agent is None:
            sys.exit("This account cannot use the selected agent.")
        if args.chat:
            chat = request("/api/chats/" + urllib.parse.quote(args.chat, safe=""))["chat"]
        else:
            chat = request("/api/chats", {"agent": args.agent, "key": str(uuid.uuid4())})
        if chat["agent"] != args.agent:
            sys.exit("The conversation belongs to a different agent.")
        if chat.get("visibility") != "private" or chat.get("ownerUserId") != me.get("userId"):
            sys.exit("Choose a private conversation owned by the signed-in user.")
        receipt = str(uuid.uuid4())
        payload = dict(origin=origin, token=token.value, chat=chat["id"],
                       label=agent.get("name") or args.agent.capitalize(), receipt=receipt)
        if gateway:
            payload["gateway"] = "https://" + gateway.netloc
        shell("content", "write", "--uri", uri, data=json.dumps(payload).encode())
        for _ in range(15):
            if receipt in shell("content", "call", "--uri", uri, "--method", "receipt"):
                print("Provisioned", payload["label"], "in conversation", chat["id"])
                return
            time.sleep(0.2)
        sys.exit("The watch did not confirm setup.")
    except BaseException:
        web.request("POST", "/logout", b"", headers)
        web.getresponse().read()
        raise
    finally:
        web.close()


if __name__ == "__main__":
    main()
