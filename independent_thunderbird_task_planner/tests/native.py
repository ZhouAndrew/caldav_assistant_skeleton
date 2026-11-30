"""Interact with the packaged XPI in a disposable Thunderbird/Radicale profile."""
import argparse
import hashlib
import json
import os
import socket
import subprocess
import tempfile
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

from marionette_driver.marionette import Marionette

parser = argparse.ArgumentParser()
parser.add_argument("--thunderbird", required=True)
parser.add_argument("--xpi", required=True)
parser.add_argument("--report", required=True)
parser.add_argument("--check-alarm", action="store_true")
parser.add_argument("--review-ui", action="store_true")
parser.add_argument("--previous-xpi")
args = parser.parse_args()
wp = json.loads(os.environ.get("PLANNER_TEST_WORDPRESS", "null"))
if wp and (wp.get("fixture") is not True or not args.previous_xpi):
    parser.error("Use an isolated WordPress fixture and pass the previous XPI")
ADDON = "independent-task-planner@zhouandrew.addons.thunderbird.net"
xpi = Path(args.xpi).resolve()
report = {"sha256": hashlib.sha256(xpi.read_bytes()).hexdigest(), "checks": {}}
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
processes = []
log_files = []


def wait(action, timeout=30):
    end = time.monotonic() + timeout
    failure = None
    while time.monotonic() < end:
        try:
            result = action()
            if result:
                return result
        except Exception as error:
            failure = error
        time.sleep(0.25)
    raise RuntimeError(f"Timed out: {failure}")


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def launch(command, path, env=None):
    log = path.open("w")
    log_files.append(log)
    process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT, env=env)
    processes.append(process)
    return process


with tempfile.TemporaryDirectory(prefix="task-planner-native-") as work:
    root = Path(work)
    server_port, automation_port = port(), port()
    base = f"http://127.0.0.1:{server_port}"

    def http(method, path, body=None, mime="text/calendar"):
        request = urllib.request.Request(base + path, data=body.encode() if body else None,
                                         method=method, headers={"Content-Type": mime, "Depth": "1",
                                             "Authorization": "Basic cGxhbm5lcjp0ZXN0"})
        with opener.open(request, timeout=8) as response:
            return response.read().decode()

    rights = root / "rights"
    rights.write_text("[all]\nuser = .*\ncollection = .*\npermissions = RrWw\n")
    config = root / "radicale.conf"
    config.write_text(f"[server]\nhosts = 127.0.0.1:{server_port}\n[auth]\ntype = none\n"
                      f"[rights]\ntype = from_file\nfile = {rights}\n"
                      f"[storage]\nfilesystem_folder = {root / 'calendar'}\n")
    results = Path(args.report).resolve()
    results.parent.mkdir(parents=True, exist_ok=True)
    client = None
    try:
        import importlib.metadata
        report["radicale"] = importlib.metadata.version("radicale")
        launch([os.sys.executable, "-m", "radicale", "--config", str(config)],
               results.with_name("radicale.log"))
        wait(lambda: http("GET", "/"))
        http("MKCALENDAR", "/planner/test/", """<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
          <D:set><D:prop><D:displayname>Planner test</D:displayname>
          <C:supported-calendar-component-set><C:comp name="VTODO"/><C:comp name="VEVENT"/>
          </C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>""", "application/xml")
        for uid, title, estimate in [("planner-alpha", "Alpha", 600), ("planner-beta", "Beta", 300)]:
            http("PUT", f"/planner/test/{uid}.ics", "\r\n".join([
                "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Planner integration test//EN", "BEGIN:VTODO",
                f"UID:{uid}", "DTSTAMP:20260101T000000Z", "CREATED:20260101T000000Z", f"SUMMARY:{title}",
                "STATUS:NEEDS-ACTION", "DESCRIPTION:Original user description",
                f"X-ZHOUANDREW-PLANNER-ESTIMATE-SECONDS:{estimate}", "END:VTODO", "END:VCALENDAR", "",
            ]))
        fixture_day = datetime.now(timezone.utc).strftime("%Y%m%d")
        for uid, title in [("meeting-one", "Fixture meeting 1"), ("meeting-two", "Fixture meeting 2")]:
            http("PUT", f"/planner/test/{uid}.ics", "\r\n".join([
                "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Planner integration test//EN", "BEGIN:VEVENT",
                f"UID:{uid}", f"DTSTAMP:{fixture_day}T000000Z", f"SUMMARY:{title}",
                f"DTSTART:{fixture_day}T080000Z", f"DTEND:{fixture_day}T081000Z",
                "TRANSP:TRANSPARENT", "END:VEVENT", "END:VCALENDAR", "",
            ]))
        profile = root / "profile"
        profile.mkdir()
        prefs = {
            "marionette.enabled": True, "marionette.port": automation_port, "app.update.enabled": False,
            "mail.provider.suppress_dialog_on_startup": True, "mail.shell.checkDefaultClient": False,
            "browser.shell.checkDefaultBrowser": False, "xpinstall.signatures.required": False,
            "extensions.autoDisableScopes": 0, "extensions.enabledScopes": 15, "mailnews.start_page.enabled": False,
            "calendar.registry.planner-test.name": "Planner test", "calendar.registry.planner-test.type": "caldav",
            "calendar.registry.planner-test.uri": base.replace("http://", "http://planner:test@") + "/planner/test/",
            "calendar.registry.planner-test.calendar-main-in-composite": True,
            "calendar.registry.planner-test.calendar-main-default": True,
            "calendar.registry.planner-test.cache.enabled": True, "calendar.list.sortOrder": "planner-test",
            "calendar.timezone.local": "UTC",
            "calendar.dialogs.new.enabled": False,
            "network.proxy.type": 0,
        }
        (profile / "user.js").write_text("\n".join(
            f"user_pref({json.dumps(key)}, {json.dumps(value)});" for key, value in prefs.items()))
        if wp and not os.environ.get("PLANNER_TEST_WORDPRESS_EXCEPTION"):
            subprocess.run(["certutil", "-N", "--empty-password", "-d", f"sql:{profile}"], check=True)
            subprocess.run(["certutil", "-A", "-d", f"sql:{profile}", "-n", "WordPress fixture",
                            "-t", "CT,,", "-i", os.environ["PLANNER_TEST_WORDPRESS_CA"]], check=True)
        env = {key: value for key, value in os.environ.items() if key != "PLANNER_TEST_WORDPRESS"}
        env.update({ "MOZ_DISABLE_CONTENT_SANDBOX": "1", "MOZ_DISABLE_RDD_SANDBOX": "1", "TZ": "UTC"})
        if not env.get("DISPLAY"):
            env["MOZ_HEADLESS"] = "1"

        def start():
            process = launch([args.thunderbird, "-no-remote", "-profile", str(profile),
                              "--marionette", "--remote-allow-system-access"],
                             results.with_name(f"thunderbird-{len(processes)}.log"), env)

            def connect():
                if process.poll() is not None:
                    raise RuntimeError(f"Thunderbird exited: {process.returncode}")
                with socket.create_connection(("127.0.0.1", automation_port), timeout=0.5):
                    return True
            wait(connect, 40)
            session = Marionette(host="127.0.0.1", port=automation_port)
            session.start_session()
            session.set_context("chrome")
            session.timeout.script = 20
            return session, process

        client, tb = start()

        def chrome(js, params=None, asynchronous=False):
            callback = client.execute_async_script if asynchronous else client.execute_script
            return callback(js, script_args=params or [])

        def planner_dom(js, params=None):
            return chrome("""const done=arguments[arguments.length-1];
              const tabs=Services.wm.getMostRecentWindow("mail:3pane").document.getElementById("tabmail");
              const matched=browser=>browser?.currentURI?.spec.includes("/ui/index.html");
              const browser=matched(tabs.selectedBrowser) ? tabs.selectedBrowser
                : tabs.tabInfo.find(t=>matched(t.browser))?.browser;
              const actor=browser?.browsingContext.currentWindowGlobal?.getActor("MarionetteCommands");
              if(!actor){done(false);return;}
              actor.executeScript("const d=document;"+arguments[0],arguments[1],{timeout:10000})
                .then(done,e=>done({error:String(e)}));
              """, [js, params or []], True)

        report["thunderbird"] = chrome("return Services.appinfo.version;")
        def install_package(package):
            installed = chrome("""const done=arguments[arguments.length-1];
          (async()=>{ const {AddonManager}=ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
          const f=Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile); f.initWithPath(arguments[0]);
          const i=await AddonManager.getInstallForFile(f); await i.install();
          const a=await AddonManager.getAddonByID(arguments[1]); done(a?.isActive || i.error);
          })().catch(e=>done(String(e)));""", [str(package), ADDON], True)
            assert installed is True, installed
        install_package(Path(args.previous_xpi).resolve() if wp else xpi)
        report["checks"]["install"] = True
        def show_native_tasks():
            chrome("""const w=Services.wm.getMostRecentWindow("mail:3pane");
              w.document.getElementById("tabmail").openTab("tasks",{}); w.calSwitchToTaskMode();""")
            wait(lambda: chrome("""const w=Services.wm.getMostRecentWindow("mail:3pane");
              return w.document.getElementById("calendar-task-tree")?.mTaskArray?.length >= 2;"""), 45)

        show_native_tasks()
        def open_planner():
            return chrome("""const w=Services.wm.getMostRecentWindow("mail:3pane");
              const button=[...w.document.querySelectorAll('[extension]')].find(b=>
                b.getAttribute("extension") === arguments[0] && b.getBoundingClientRect().width);
              if(!button) return false;
              button.click(); return true;""", [ADDON])

        if wait(open_planner, 15):
            report["checks"]["toolbarEntry"] = True
        try:
            wait(lambda: planner_dom('return d.querySelectorAll("#tasks tr[data-key]").length === 2;'), 45)
        except RuntimeError:
            print("UI", planner_dom('return {url:d.URL, status:d.getElementById("status")?.textContent, tasks:d.getElementById("tasks")?.textContent};'), flush=True)
            print("TABS", chrome('const w=Services.wm.getMostRecentWindow("mail:3pane");return w.document.getElementById("tabmail").tabInfo.map(t=>[t.mode.name,t.browser?.currentURI?.spec, t.browser?.contentDocument?.URL]);'), flush=True)
            print("CONSOLE", chrome('return Services.console.getMessageArray().slice(-30).map(m=>m.message||"");'), flush=True)
            raise
        report["checks"]["nativeTasksInPlanner"] = True
        if wp:
            def wp_settings():
                assert planner_dom("""d.querySelector('[data-page="settings"]').click();return true;""") is True
                wait(lambda: planner_dom('return !d.getElementById("settings").hidden;') is True)

            def fill_wp(values):
                assert planner_dom("""const form=d.getElementById("wordpressForm");
                  for(const [name,value] of Object.entries(arguments[0])){
                    const input=form.elements[name];
                    if(input.type==="checkbox") input.checked=value; else input.value=value;
                    input.dispatchEvent(new Event("input",{bubbles:true}));
                  }
                  return true;""", [values]) is True

            def submit_wp():
                assert planner_dom('d.getElementById("wordpressForm").requestSubmit();return true;') is True

            def wp_status(text):
                return planner_dom('return d.getElementById("wordpressStatus")?.textContent.includes(arguments[0]);',
                                   [text]) is True

            wp_settings()
            fill_wp({"site": wp["site"], "user": wp["user"], "password": wp["password"]})
            submit_wp()
            wait(lambda: planner_dom('return d.getElementById("status").textContent.includes("已保存 WordPress");') is True)
            assert chrome("""const w=Services.wm.getMostRecentWindow("mail:3pane");
              const tabs=w.document.getElementById("tabmail");
              tabs.closeTab(tabs.currentTabInfo);return true;""") is True
            install_package(xpi)
            client.delete_session()
            client = None
            tb.terminate()
            tb.wait(10)
            client, tb = start()
            show_native_tasks()
            wait(open_planner, 30)
            wait(lambda: planner_dom('return d.querySelectorAll("#tasks tr[data-key]").length === 2;') is True)
            wp_settings()

            def saved_wp():
                return planner_dom("""const input=d.getElementById("wordpressForm").elements.password;
                  return input.value==="" && input.placeholder.includes("已保存");""") is True

            def vault_matches(exists):
                return chrome("""const done=arguments[arguments.length-1];
                  Services.logins.searchLoginsAsync({origin:"chrome://messenger",httpRealm:"Thunderbird Task Planner · WordPress"})
                    .then(entries=>done(arguments[1] ? entries.length===1 && entries[0].password===arguments[0]
                                                    : entries.length===0),()=>done(false));""",
                              [wp["password"], exists], True) is True

            try:
                wait(saved_wp, 8)
            except RuntimeError:
                print("WordPress migration state:", planner_dom("""return {
                  newForm:!!d.getElementById("wordpressStatus"),
                  status:d.getElementById("wordpressStatus")?.textContent,
                  hasSite:!!d.getElementById("wordpressForm").elements.site.value,
                  hasUser:!!d.getElementById("wordpressForm").elements.user.value
                };"""), flush=True)
                raise
            assert vault_matches(True)
            report["checks"]["oldPasswordMigratedToThunderbirdLoginManager"] = True
            fill_wp({"password": "invalid-fixture-password"})
            if os.environ.get("PLANNER_TEST_WORDPRESS_EXCEPTION"):
                wait(lambda: wp_status("无法通过 HTTPS 连接 WordPress"))
                assert planner_dom('d.getElementById("wordpressCertificate").click();return true;') is True
                def confirm_private_certificate():
                    return chrome("""for(const w of Services.wm.getEnumerator(null)){
                      if(!w.location.href.endsWith("exceptionDialog.xhtml")) continue;
                      const location=w.document.getElementById("locationTextBox");
                      const confirm=w.document.querySelector("dialog")?.getButton("extra1");
                      if(!location?.readOnly || location.value!==arguments[0] || confirm?.disabled!==false) return false;
                      confirm.click(); return true;
                    }return false;""", [wp["site"]]) is True
                wait(confirm_private_certificate)
                report["checks"]["privateWordPressUsesNativeSiteCertificateException"] = True
            try:
                wait(lambda: wp_status("拒绝了用户名或应用密码"), 12)
            except RuntimeError:
                print("WordPress verification state:", planner_dom('return d.getElementById("wordpressStatus").textContent;'),
                      flush=True)
                raise
            assert vault_matches(True)
            fill_wp({"password": wp["password"]})
            wait(lambda: wp_status("凭据验证通过"))
            assert vault_matches(True)
            fill_wp({"enabled": True})
            submit_wp()
            wait(lambda: wp_status("已保存 WordPress 设置"))
            wait(saved_wp)
            report["checks"]["automaticWordPressProbeRejectsAndAcceptsWithoutSaving"] = True
            assert planner_dom("""d.querySelector('[data-page="plan"]').click();return true;""") is True
        def refresh_calendar():
            chrome("""const {cal}=ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
              cal.manager.getCalendarById("planner-test").refresh();""")

        if args.review_ui:
            import re
            expected_order = re.compile(r"(?m)^X-ZHOUANDREW-PLANNER-ORDER:(\d+)\s*$")

            def read_order(uid):
                return expected_order.search(http("GET", f"/planner/test/{uid}.ics"))

            originals = {uid: http("GET", f"/planner/test/{uid}.ics") for uid in ("planner-alpha", "planner-beta")}
            for uid, raw in originals.items():
                http("PUT", f"/planner/test/{uid}.ics",
                     raw.replace("END:VTODO", "X-ZHOUANDREW-PLANNER-ORDER:316\r\nEND:VTODO"))
            refresh_calendar()
            wait(lambda: planner_dom("""const rows=[...d.querySelectorAll("#tasks tr[data-key]")];
              return rows.map(row=>row.cells[0].textContent).join()==="316,317";""") is True)
            assert planner_dom("""const rows=d.querySelectorAll("#tasks tr[data-key]");
              rows[1].click();d.getElementById("up").click();return true;""") is True
            wait(lambda: read_order("planner-alpha").group(1) == "317" and
                         read_order("planner-beta").group(1) == "316")
            for uid, raw in originals.items():
                http("PUT", f"/planner/test/{uid}.ics", raw)
            refresh_calendar()
            wait(lambda: planner_dom("""const rows=[...d.querySelectorAll("#tasks tr[data-key]")];
              return rows.map(row=>row.cells[0].textContent).join()==="1,2";""") is True)
            report["checks"]["legacyDuplicateOrderNumbersCanBeMoved"] = True
        if args.review_ui:
            assert planner_dom("""d.querySelector('[data-page="settings"]').click();
              const f=d.getElementById("settingsForm");
              if(!f.elements.enabled.checked || f.elements.target.value) return false;
              f.elements.minimum.value="0.5";
              d.getElementById("addWindow").click();
              d.querySelector('[data-bound="start"]').value="08:00";
              f.requestSubmit(); return true;""") is True
            wait(lambda: planner_dom("""return d.getElementById("planSettingsStatus").textContent.includes("第 1 个时间段") &&
              d.querySelector('[data-bound="start"]').value==="08:00";""") is True)
            assert planner_dom("""d.querySelector('[data-bound="start"]').value="";
              d.getElementById("settingsForm").requestSubmit();return true;""") is True
            wait(lambda: planner_dom("""return d.getElementById("planSettingsStatus").textContent.includes("已保存") &&
              d.getElementById("planSettingsStatus").textContent.includes("选择目标日历") &&
              !d.querySelector('[data-bound="start"]');""") is True)
            report["checks"]["planSettingsSaveBeforeCalendarAndWindowsAreConfigured"] = True
            report["checks"]["incompleteWindowReportsErrorAndKeepsDraft"] = True
            assert planner_dom("""d.querySelector('[data-page="plan"]').click();return true;""") is True
        planner_dom('d.getElementById("native").click(); return true;')
        wait(lambda: planner_dom('return d.getElementById("status").textContent.includes("已复制");'))
        report["checks"]["manualFilterSync"] = True
        if args.review_ui:
            from PIL import ImageGrab

            def capture(name):
                ImageGrab.grab().save(results.with_name(name + ".png"))

            def search(text):
                assert planner_dom("""const input=d.getElementById("search");
                  input.focus(); input.value=arguments[0]; input.dispatchEvent(new Event("input",{bubbles:true}));
                  return true;""", [text]) is True

            assert planner_dom("""return d.getElementById("previewEmpty").hidden===false &&
              d.querySelectorAll("#previewEvents .preview-event").length===0 &&
              d.getElementById("allPreviewEvents").checked===false;""") is True
            assert planner_dom("""d.getElementById("allPreviewEvents").click();
              const boxes=[...d.querySelectorAll("#previewEvents .preview-event")];
              const first=boxes.find(item=>item.textContent.includes("Fixture meeting 1"));
              const second=boxes.find(item=>item.textContent.includes("Fixture meeting 2"));
              return !!first && !!second && first.style.top===second.style.top &&
                first.style.insetInlineStart!==second.style.insetInlineStart &&
                d.getElementById("previewHours").children.length===24;""") is True
            assert planner_dom('d.getElementById("allPreviewEvents").click();return true;') is True
            report["checks"]["dayPreviewDefaultsToTaskEventsAndPlacesOverlapsSideBySide"] = True

            search("Beta")
            wait(lambda: planner_dom("""const rows=[...d.querySelectorAll("#tasks tr[data-key]")];
              return rows.length===1 && rows[0].textContent.includes("Beta");""") is True)
            assert chrome("""const w=Services.wm.getMostRecentWindow("mail:3pane");
              return w.document.getElementById("calendar-task-tree").mTaskArray.length >= 2;""") is True
            search("no matching task")
            wait(lambda: planner_dom('return d.getElementById("tasks").textContent.includes("没有符合当前条件的任务");') is True)
            capture("01-search-empty")
            search("")
            wait(lambda: planner_dom('return d.querySelectorAll("#tasks tr[data-key]").length === 2;') is True)
            assert planner_dom("""const rows=d.querySelectorAll("#tasks tr[data-key]");
              rows[0].focus();
              rows[0].dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowDown",bubbles:true,cancelable:true}));
              return d.activeElement===rows[1] && rows[1].getAttribute("aria-selected")==="true"
                && !d.getElementById("up").disabled && d.getElementById("down").disabled;""") is True
            report["checks"]["searchIndependentFromNativeTasksAndEmptyState"] = True
            report["checks"]["keyboardSelectsTaskAndUpdatesMoveButtons"] = True
        def native_menu(script):
            return chrome("""const w=Services.wm.getMostRecentWindow("mail:3pane");
              const menu=w.document.getElementById("task-planner-native-menu");
              const item=id=>menu?.querySelector('[data-planner-command="'+id+'"]');
              if(menu?.state!=="open")return false;""" + script)

        if args.review_ui:
            assert planner_dom("""const row=d.querySelector("#tasks tr[data-key]");
              row.focus();
              row.dispatchEvent(new KeyboardEvent("keydown",{key:"F10",shiftKey:true,bubbles:true,cancelable:true}));
              return true;""") is True
            wait(lambda: native_menu("""const original=w.document.getElementById("task-context-menu-modify");
              return menu.localName==="menupopup" &&
                menu.namespaceURI==="http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul" &&
                item("open")?.getAttribute("label")===original.getAttribute("label") &&
                !!item("open")?.getAttribute("label") && !!item("progress:25") &&
                item("postpone:P1D").parentNode.parentNode.disabled;""") is True, 10)
            assert native_menu("""item("progress:25").dispatchEvent(new w.Event("command",{bubbles:true}));return true;""") is True
            wait(lambda: "PERCENT-COMPLETE:25" in http("GET", "/planner/test/planner-alpha.ics"), 15)
            wait(lambda: planner_dom("""return [...d.querySelectorAll("#tasks tr[data-key]")]
              .some(row=>row.textContent.includes("Alpha") && row.textContent.includes("IN-PROCESS"));""") is True, 20)
            assert planner_dom("""const row=[...d.querySelectorAll("#tasks tr[data-key]")].find(r=>r.textContent.includes("Alpha"));
              row.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,button:2}));
              return true;""") is True
            wait(lambda: native_menu("""if(!item("progress:25")?.hasAttribute("checked"))return false;
              item("progress:0").dispatchEvent(new w.Event("command",{bubbles:true}));return true;""") is True, 10)
            wait(lambda: "PERCENT-COMPLETE:25" not in http("GET", "/planner/test/planner-alpha.ics"), 15)
            wait(lambda: planner_dom("""return [...d.querySelectorAll("#tasks tr[data-key]")]
              .some(row=>row.textContent.includes("Alpha") && !row.textContent.includes("IN-PROCESS"));""") is True, 20)
            report["checks"]["taskContextMenuUsesNativePopupLabelsAndProgressWrites"] = True
            assert planner_dom("""const rows=d.querySelectorAll("#tasks tr[data-key]");
              rows[1].dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,button:2}));
              return rows[1].getAttribute("aria-selected")==="true";""") is True
            wait(lambda: native_menu("""if(item("up").disabled || !item("down").disabled ||
              item("up").parentNode.parentNode.getAttribute("label")!=="任务排序")return false;
              item("up").dispatchEvent(new w.Event("command",{bubbles:true}));return true;""") is True, 10)
            report["checks"]["taskContextMenuRetainsPlannerSortingSubmenu"] = True
        else:
            planner_dom("""const rows=d.querySelectorAll("#tasks tr[data-key]"); rows[1].click();
              d.getElementById("up").click(); return true;""")
        wait(lambda: "X-ZHOUANDREW-PLANNER-ORDER:2" in http("GET", "/planner/test/planner-alpha.ics") and
             "X-ZHOUANDREW-PLANNER-ORDER:1" in http("GET", "/planner/test/planner-beta.ics"), 40)
        report["checks"]["moveAndServerReadback"] = True
        if args.review_ui:
            def open_menu(table, title):
                return planner_dom("""const row=[...d.querySelectorAll(arguments[0])].find(r=>r.textContent.includes(arguments[1]));
                  if(!row)return false;
                  row.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,button:2}));return true;""",
                  [table, title]) is True

            def menu_command(action):
                return native_menu("""const option=item(""" + json.dumps(action) + """);
                  if(!option || option.disabled)return false;
                  option.dispatchEvent(new w.Event("command",{bubbles:true}));return true;""") is True

            assert open_menu("#tasks tr[data-key]", "Alpha")
            wait(lambda: native_menu("""return !!item("cut") && !!item("copy") && !!item("paste") &&
              !!item("convert-message") && !!item("convert-event");""") is True, 10)
            assert menu_command("convert-event")

            def close_conversion(is_event, title):
                return chrome("""for(const w of Services.wm.getEnumerator(null)){
                  const args=w.arguments?.[0], entry=args?.calendarEvent;
                  if(w.location.href.endsWith("calendar-event-dialog.xhtml") && args.mode==="new" &&
                     entry?.isEvent()===arguments[0] && entry.title===arguments[1]){
                    w.close();return true;
                  }
                }return false;""", [is_event, title]) is True

            wait(lambda: close_conversion(True, "Alpha"), 15)
            assert open_menu("#agenda tr", "Fixture meeting 1")
            wait(lambda: menu_command("convert-task"), 10)
            wait(lambda: close_conversion(False, "Fixture meeting 1"), 15)
            report["checks"]["rowMenusOpenNativeConversionEditors"] = True

            chrome("""const w=Services.wm.getMostRecentWindow("mail:3pane");
              Services.prefs.setBoolPref("calendar.paste.intoSelectedCalendar",true);
              Services.prefs.setBoolPref("calendar.item.promptDelete",false);
              const {cal}=ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
              const target=cal.manager.getCalendarById("planner-test");
              for(const calendar of cal.manager.getCalendars()) {
                if(calendar.id!==target.id) calendar.readOnly=true;
              }
              cal.view.getCompositeCalendar(w).defaultCalendar=target;
              return w.getSelectedCalendar()?.id;""")
            fixture_path = "/planner/test/clipboard-fixture.ics"
            http("PUT", fixture_path, http("GET", "/planner/test/meeting-one.ics")
                 .replace("UID:meeting-one", "UID:clipboard-fixture")
                 .replace("SUMMARY:Fixture meeting 1", "SUMMARY:Clipboard fixture"))
            chrome("""const {cal}=ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
              cal.manager.getCalendarById("planner-test").refresh();""")
            wait(lambda: open_menu("#agenda tr", "Clipboard fixture"), 20)
            wait(lambda: menu_command("cut"), 10)

            def clipboard_original_deleted():
                import urllib.error
                try:
                    http("GET", fixture_path)
                except urllib.error.HTTPError as error:
                    if error.code == 404:
                        return True
                    raise
                return False

            wait(clipboard_original_deleted, 20)
            print("Native cut confirmed on the CalDAV server", flush=True)
            assert open_menu("#agenda tr", "Fixture meeting 1")
            wait(lambda: menu_command("paste"), 10)

            def pasted_item():
                from xml.etree import ElementTree as xml
                listing = xml.fromstring(http("REPORT", "/planner/test/", """<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
                  <D:prop><C:calendar-data/></D:prop><C:filter><C:comp-filter name="VCALENDAR">
                  <C:comp-filter name="VEVENT"/></C:comp-filter></C:filter></C:calendar-query>""", "application/xml"))
                for row in listing.iter("{DAV:}response"):
                    data = row.find(".//{urn:ietf:params:xml:ns:caldav}calendar-data")
                    if data is not None and "SUMMARY:Clipboard fixture" in (data.text or ""):
                        return row.findtext("{DAV:}href")
                return False

            try:
                pasted_path = wait(pasted_item, 20)
            except RuntimeError:
                print("Paste state:", chrome("""const w=Services.wm.getMostRecentWindow("mail:3pane");
                  const {cal}=ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
                  return {view:w.currentView()?.id, day:w.currentView()?.selectedDay?.icalString,
                    selected:w.getSelectedCalendar()?.id, canPaste:w.canPaste(),
                    calendars:cal.manager.getCalendars().map(c=>[c.id,c.readOnly,c.getProperty("currentStatus")]),
                    windows:[...Services.wm.getEnumerator(null)].map(w=>w.document.documentURI),
                    console:Services.console.getMessageArray().slice(-12).map(m=>m.message)};"""), flush=True)
                print("Recent CalDAV writes:", "\n".join(line for line in results.with_name("radicale.log").read_text()
                      .splitlines() if "PUT request" in line or "DELETE request" in line)[-2400:], flush=True)
                raise
            assert pasted_path != fixture_path
            http("DELETE", pasted_path)
            report["checks"]["rowMenusCutAndPasteThroughNativeClipboardAndCalDAV"] = True
            print("Native clipboard and conversion to task/event verified", flush=True)

            chrome("""const {MailServices}=ChromeUtils.importESModule("resource:///modules/MailServices.sys.mjs");
              const {cal}=ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
              const accounts=MailServices.accounts;
              let local;
              try { local=accounts.localFoldersServer; } catch {}
              const account=local ? accounts.findAccountForServer(local) : accounts.createLocalMailAccount();
              const identity=accounts.createIdentity();
              identity.email="planner-test@example.invalid";
              identity.fullName="Planner test";
              account.addIdentity(identity);
              cal.manager.getCalendarById("planner-test").setProperty("imip.identity.key",identity.key);""")
            assert open_menu("#tasks tr[data-key]", "Alpha")
            wait(lambda: menu_command("convert-message"), 10)

            def close_message_draft():
                return chrome("""const draft=Services.wm.getMostRecentWindow("msgcompose");
                  if(draft?.document.getElementById("msgSubject")?.value!=="Alpha") return false;
                  draft.gContentChanged=false;
                  draft.setTimeout(()=>draft.close(),0);
                  return true;""") is True

            wait(close_message_draft, 15)
            report["checks"]["rowMenuConvertsTaskIntoNativeUnsentMessage"] = True
        planner_dom('d.querySelector("#tasks tr[data-key]").click(); d.getElementById("openTask").click(); return true;')

        def editor(js):
            return chrome("""for (const w of Services.wm.getEnumerator(null)) {
              const frames=w.document.querySelectorAll("iframe, browser");
              for (const frame of frames) { const d=frame.contentDocument;
              if (d?.getElementById("task-planner-tab")) { """ + js + """ } }
              } return false;""")

        try:
            wait(lambda: editor('return true;'), 20)
        except RuntimeError:
            print("EDITOR", chrome('''return [...Services.wm.getEnumerator(null)].map(w=>[w.location.href,
                [...w.document.querySelectorAll("iframe, browser")].map(f=>[f.id,f.contentDocument?.URL,
                f.contentWindow?.calendarItem?.title])]);'''), flush=True)
            print("STATUS", planner_dom('return d.getElementById("status")?.textContent;'), flush=True)
            print("CONSOLE", chrome('return Services.console.getMessageArray().slice(-25).map(m=>m.message||"");'), flush=True)
            raise
        assert editor("""const tab=d.getElementById("task-planner-tab");
          tab.parentNode.selectedItem=tab;
          const inputs=tab.parentNode.parentNode.querySelectorAll("tabpanel input[type=number]");
          const inputs2=[...inputs].filter(node=>node.max==="59" || node.min==="0");
          inputs2[0].value="12";inputs2[1].value="15";
          inputs2[1].dispatchEvent(new d.defaultView.Event("input",{bubbles:true}));
          [...d.querySelectorAll("button")].find(button=>button.textContent==="添加事件").click();
          return true;""")
        wait(lambda: editor('return d.querySelectorAll("tabpanel input[type=checkbox]").length >= 2;'))
        assert editor("""const checks=[...d.querySelectorAll("tabpanel input[type=checkbox]")].filter(input=>
            input.parentNode.textContent.includes("Fixture meeting"));
          if(checks.length!==2)return false;
          for(const check of checks)check.click();
          [...d.querySelectorAll("button")].find(button=>button.textContent==="添加 2 项").click();
          w.document.getElementById("cmd_accept").doCommand(); return true;""")
        wait(lambda: "X-ZHOUANDREW-PLANNER-ESTIMATE-SECONDS:735" in http("GET", "/planner/test/planner-beta.ics"), 40)
        report["checks"]["nativePlanningTabAndSeconds"] = True
        task_ics = http("GET", "/planner/test/planner-beta.ics")
        assert "meeting-one" in task_ics and "meeting-two" in task_ics and task_ics.count("RELATED-TO") == 2
        assert "Original user description" in task_ics
        report["checks"]["nativeMultiEventLinks"] = True
        if args.review_ui:
            wait(lambda: planner_dom("""const text=d.getElementById("previewEvents").textContent;
              return text.includes("Fixture meeting 1") && text.includes("Fixture meeting 2");""") is True)

        wait(lambda: not editor("return true;"), 15)
        # Exercise links imported without the plug-in's optional iCalendar parameter.
        import re
        unfolded = re.sub(r"\r?\n[ \t]", "", task_ics)
        assert "X-ZHOUANDREW-PLANNER=TRUE" in unfolded
        assert unfolded.count("X-ZHOUANDREW-PLANNER-CALENDAR=planner-test") == 2
        report["checks"]["savedLinksCarrySelectedCalendar"] = True
        raw_relationships = unfolded.splitlines()
        migrated = [
            "RELATED-TO;RELTYPE=SIBLING:meeting-one"
            if line.startswith("RELATED-TO") and line.endswith(":meeting-one") else line
            for line in raw_relationships
        ]
        index = migrated.index("END:VTODO")
        migrated[index:index] = ["RELATED-TO;RELTYPE=PARENT:planner-alpha", "RELATED-TO;RELTYPE=PARENT:meeting-one"]
        http("PUT", "/planner/test/planner-beta.ics", "\r\n".join(migrated) + "\r\n")
        chrome("""const {cal}=ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
          cal.manager.getCalendarById("planner-test").refresh();""")
        wait(lambda: chrome("""const done=arguments[arguments.length-1];
          const {cal}=ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
          cal.manager.getCalendarById("planner-test").getItem("planner-beta").then(item=>
            done(item?.getRelations().some(rel=>rel.relId==="planner-alpha")));""", asynchronous=True))
        planner_dom('d.querySelector("#tasks tr[data-key]").click(); d.getElementById("openTask").click();return true;')
        assert wait(lambda: editor("""const tab=d.getElementById("task-planner-tab");
          tab.parentNode.selectedItem=tab;
          const rows=[...d.querySelectorAll("tabpanel li")];
          const row=rows.find(item=>item.textContent.includes("Fixture meeting 1"));
          return Boolean(row?.querySelector("button"));
          """), 15)
        assert editor("""const rows=[...d.querySelectorAll("tabpanel li")];
          rows.find(item=>item.textContent.includes("Fixture meeting 1")).querySelector("button").click();
          w.document.getElementById("cmd_accept").doCommand();return true;""")
        def check_removal():
            task = re.sub(r"\r?\n[ \t]", "", http("GET", "/planner/test/planner-beta.ics"))
            return ("RELATED-TO;RELTYPE=SIBLING:meeting-one" not in task and
                    "RELATED-TO;RELTYPE=PARENT:meeting-one" in task and
                    "RELATED-TO;RELTYPE=PARENT:planner-alpha" in task and
                    task.count("RELATED-TO") == 3 and ":meeting-two" in task and
                    "Original user description" in task)
        try:
            wait(check_removal, 12)
        except RuntimeError:
            print("REMAINING", re.sub(r"\r?\n[ \t]", "", http("GET", "/planner/test/planner-beta.ics")), flush=True)
            raise
        wait(lambda: not editor("return true;"), 15)
        assert "SUMMARY:Fixture meeting 1" in http("GET", "/planner/test/meeting-one.ics")
        planner_dom('d.querySelector("#tasks tr[data-key]").click(); d.getElementById("openTask").click();return true;')
        wait(lambda: editor("""const rows=[...d.querySelectorAll("tabpanel li")];
          return rows.some(row=>row.textContent.includes("Fixture meeting 2") && row.querySelector("button")) &&
            !rows.some(row=>row.textContent.includes("Fixture meeting 1"));"""), 15)
        assert editor('w.document.getElementById("cmd_accept").doCommand();return true;')
        report["checks"]["removeReopenedEventLinkPreservesEventAndOtherRelations"] = True
        if args.review_ui:
            wait(lambda: planner_dom("""const text=d.getElementById("previewEvents").textContent;
              return !text.includes("Fixture meeting 1") && text.includes("Fixture meeting 2");""") is True)
            report["checks"]["dayPreviewTracksNativeLinkEdits"] = True

        local = datetime.now(timezone.utc)
        start_time = (local + timedelta(minutes=5)).strftime("%H:%M")
        end_time = (local + timedelta(minutes=32)).strftime("%H:%M")
        if start_time >= end_time:
            raise RuntimeError("Run schedule acceptance away from midnight")
        assert planner_dom("""d.querySelector('[data-page="settings"]').click(); d.getElementById("addWindow").click();
          const f=d.getElementById("settingsForm");
          if(!f.elements.enabled.checked)return false;
          f.elements.leads.value="1，0";
          const options=[...f.elements.target.options]; f.elements.target.value=options.find(o=>o.value==="planner-test").value;
          d.querySelector('[data-bound="start"]').value=arguments[0];
          d.querySelector('[data-bound="end"]').value=arguments[1]; f.requestSubmit(); return true;""", [start_time, end_time])
        query = """<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><C:calendar-data/></D:prop>
          <C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"/></C:comp-filter></C:filter></C:calendar-query>"""

        def event_data():
            from xml.etree import ElementTree as xml
            root = xml.fromstring(http("REPORT", "/planner/test/", query, "application/xml"))
            return "\n".join(data.text for data in root.iter("{urn:ietf:params:xml:ns:caldav}calendar-data")
                             if data.text and "X-ZHOUANDREW-PLANNER-BINDING" in data.text)

        original = wait(lambda: (body if body.count("BEGIN:VEVENT") == 2 and body.count("BEGIN:VALARM") == 4 else False)
                        if (body := event_data()) else False, 55)
        assert original.count("TRIGGER:-PT1M") == 2
        report["checks"]["defaultEventCreationWithMultipleAlarms"] = True
        if args.review_ui:
            def save_plan(script, values=None):
                assert planner_dom("""d.querySelector('[data-page="settings"]').click();
                  const f=d.getElementById("settingsForm");""" + script + """
                  f.requestSubmit(); return true;""", values) is True
                wait(lambda: planner_dom("""const f=d.getElementById("settingsForm");
                  return !f.querySelector('button[type=submit]').disabled &&
                    d.getElementById("planSettingsStatus").textContent.includes("已保存");""") is True)

            def read_events(count, offset=None):
                def expected():
                    body = event_data()
                    return body if body.count("BEGIN:VEVENT") == 2 and body.count("BEGIN:VALARM") == count and (
                        not offset or body.count(offset) == 2) else False
                return wait(expected, 35)

            def event_uids(body):
                return set(re.findall(r"(?m)^UID:(.+)$", body))

            initial_uids = event_uids(original)
            save_plan("f.elements.enabled.checked=false;")
            assert event_uids(read_events(0)) == initial_uids
            report["checks"]["disablingPlanRemovesFutureAlarmsFromCalDAV"] = True
            save_plan("f.elements.enabled.checked=true;")
            assert event_uids(read_events(4, "TRIGGER:-PT1M")) == initial_uids
            save_plan('d.getElementById("windows").replaceChildren();')
            assert event_uids(read_events(0)) == initial_uids
            report["checks"]["clearingAllWindowsRemovesFutureAlarmsFromCalDAV"] = True
            save_plan("""d.getElementById("addWindow").click();
              d.querySelector('[data-bound="start"]').value=arguments[0];
              d.querySelector('[data-bound="end"]').value=arguments[1];""", [start_time, end_time])
            assert event_uids(read_events(4, "TRIGGER:-PT1M")) == initial_uids
            report["checks"]["restoringWindowsReattachesAlarmsToTheSameEvents"] = True

            chrome("Services.io.manageOfflineStatus=false; Services.io.offline=true;")
            try:
                save_plan('f.elements.leads.value="2，0";')
                wait(lambda: planner_dom("""return d.getElementById("planSyncStatus").textContent
                  .includes("Thunderbird 当前离线");""") is True, 20)
                assert event_data().count("TRIGGER:-PT1M") == 2
                report["checks"]["offlineSettingsSaveShowsLocalisedCalDAVError"] = True
            finally:
                chrome("Services.io.offline=false;")
            assert event_uids(read_events(4, "TRIGGER:-PT2M")) == initial_uids
            report["checks"]["reconnectUpdatesOriginalEventsWithoutDuplication"] = True
            save_plan('f.elements.leads.value="1，0";')
            original = read_events(4, "TRIGGER:-PT1M")
            capture("02-reminder-settings")
            assert planner_dom("""d.querySelector('[data-page="plan"]').click();return true;""") is True
            wait(lambda: planner_dom("""const labels=[...d.querySelectorAll("#agenda tr")].map(row=>row.cells[1]?.textContent);
              return labels.some(label=>label?.includes("日历事件")) &&
                labels.some(label=>label?.includes("已排程")) && !labels.some(label=>label?.includes("已提醒"));""") is True)
            wait(lambda: planner_dom("""const rows=[...d.querySelectorAll("#previewEvents .preview-event")];
              return rows.length===3 && rows.some(row=>row.textContent.trim().startsWith("Alpha")) &&
                rows.some(row=>row.textContent.trim().startsWith("Beta")) &&
                rows.some(row=>row.textContent.includes("Fixture meeting 2"));""") is True)
            assert planner_dom("""const item=[...d.querySelectorAll("#previewEvents .preview-event")].find(row=>
              row.textContent.startsWith("Beta"));
              item.scrollIntoView({block:"center"});return true;""") is True
            capture("03-tasks-and-calendar")
            assert planner_dom("""const item=[...d.querySelectorAll("#previewEvents .preview-event")].find(row=>
              row.textContent.startsWith("Beta"));
              item.dispatchEvent(new MouseEvent("dblclick",{bubbles:true}));return true;""") is True
            report["checks"]["timelineShowsExistingAndGeneratedRows"] = True
            def open_scheduled_beta():
                return planner_dom("""const row=[...d.querySelectorAll("#agenda tr")].find(row=>
                  row.cells[1]?.textContent.includes("已排程") && row.cells[2]?.textContent==="Beta");
                  if(!row || row.tabIndex!==0) return false;
                  row.dispatchEvent(new MouseEvent("dblclick",{bubbles:true}));
                  return true;""") is True

            def close_read_only_beta():
                return chrome("""for (const w of Services.wm.getEnumerator(null)) {
                  const args=w.arguments?.[0];
                  if(w.location.href.endsWith("calendar-summary-dialog.xhtml") &&
                     args?.mode==="view" && args.calendarEvent?.isEvent() &&
                     args.calendarEvent?.title==="Beta" && args.calendarEvent.getProperty("X-ZHOUANDREW-PLANNER-BINDING")){
                    w.close(); return true;
                  }
                } return false;""") is True

            wait(close_read_only_beta)
            report["checks"]["dayPreviewGeneratedCardOpensNativeReadOnlyEvent"] = True
            assert planner_dom("""const row=[...d.querySelectorAll("#agenda tr")].find(row=>
              row.cells[1]?.textContent.includes("已排程") && row.cells[2]?.textContent==="Beta");
              if(!row) return false;
              row.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,button:2}));
              return row.getAttribute("aria-selected")==="true";""") is True
            wait(lambda: native_menu("""if(!item("open") || !item("source") || item("delete") || item("edit") ||
                !item("cut")?.disabled || !item("paste") || !item("convert-task"))return false;
              item("open").dispatchEvent(new w.Event("command",{bubbles:true}));return true;""") is True, 10)
            wait(close_read_only_beta)
            report["checks"]["scheduledEventContextMenuOpensNativeReadOnlyEvent"] = True
            assert open_scheduled_beta()
            wait(close_read_only_beta)
            search("Alpha")
            wait(lambda: planner_dom("""const rows=[...d.querySelectorAll("#tasks tr[data-key]")];
              return rows.length===1 && rows[0].textContent.includes("Alpha");""") is True)
            wait(lambda: planner_dom("""const text=d.getElementById("previewEvents").textContent;
              return text.includes("Alpha") && !text.includes("Beta") && !text.includes("Fixture meeting 2") &&
                d.querySelectorAll("#previewEvents .preview-event").length===1 &&
                !d.querySelector("#previewEvents .preview-unwritten");""") is True)
            report["checks"]["dayPreviewFollowsBrowsingFilterWithoutRewritingEvents"] = True
            assert event_data() == original
            assert planner_dom('return !d.getElementById("applyPlanFilter").hidden;') is True
            assert open_scheduled_beta()
            wait(close_read_only_beta)
            report["checks"]["generatedTimelineOpensReadOnlyCalendarEventWithTaskFilteredOut"] = True
            meeting_path = "/planner/test/meeting-one.ics"
            meeting = http("GET", meeting_path)
            http("PUT", meeting_path, meeting.replace("SUMMARY:Fixture meeting 1", "SUMMARY:Changed on server"))
            assert planner_dom("""if(d.getElementById("agenda").textContent.includes("Changed on server")) return false;
              d.getElementById("refreshEvents").click();return true;""") is True
            wait(lambda: planner_dom("""return d.getElementById("eventRefreshStatus").textContent==="已刷新" &&
              d.getElementById("agenda").textContent.includes("Changed on server") &&
              d.getElementById("search").value==="Alpha";""") is True, 20)
            assert event_uids(event_data()) == initial_uids
            report["checks"]["manualEventRefreshFetchesCalDAVAndPreservesBrowsingFilter"] = True
            chrome("Services.io.manageOfflineStatus=false; Services.io.offline=true;")
            try:
                assert planner_dom('d.getElementById("refreshEvents").click();return true;') is True
                wait(lambda: planner_dom("""return d.getElementById("eventRefreshStatus").textContent
                  .includes("CalDAV 离线") && !d.getElementById("refreshEvents").disabled;""") is True, 12)
                report["checks"]["manualEventRefreshReportsOfflineAndAllowsRetry"] = True
            finally:
                chrome("Services.io.offline=false;")
            search("")
            wait(lambda: planner_dom('return d.querySelectorAll("#tasks tr[data-key]").length === 2;') is True)
            report["checks"]["browsingFilterDoesNotRewriteGeneratedEvents"] = True
        import re
        uid_before = set(re.findall(r"(?m)^UID:(.+)$", original))
        dates_before = re.findall(r"(?m)^DTSTART:(.+)$", original)
        def alpha_preview_position():
            return planner_dom("""return [...d.querySelectorAll("#previewEvents .preview-event")].find(row=>
              row.textContent.startsWith("Alpha"))?.style.top || false;""")

        old_preview_position = wait(alpha_preview_position) if args.review_ui else None
        stored = http("GET", "/planner/test/planner-beta.ics")
        http("PUT", "/planner/test/planner-beta.ics", stored.replace(
            "X-ZHOUANDREW-PLANNER-ESTIMATE-SECONDS:735", "X-ZHOUANDREW-PLANNER-ESTIMATE-SECONDS:810"))
        print("Waiting for background detection of a server-side source task edit", flush=True)
        updated = wait(lambda: (value if re.findall(r"(?m)^DTSTART:(.+)$", value) != dates_before else False)
                       if (value := event_data()) else False, 95)
        assert set(re.findall(r"(?m)^UID:(.+)$", updated)) == uid_before
        report["checks"]["backgroundSourceMutationReusesOriginalEvent"] = True
        if args.review_ui:
            wait(lambda: (position := alpha_preview_position()) and position != old_preview_position, 20)
            report["checks"]["dayPreviewMovesEventAfterServerSideTaskEdit"] = True
        stored = http("GET", "/planner/test/planner-beta.ics")
        http("PUT", "/planner/test/planner-beta.ics", stored.replace("STATUS:NEEDS-ACTION", "STATUS:CANCELLED"))
        chrome("""const {cal}=ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
          cal.manager.getCalendarById("planner-test").refresh();""")
        wait(lambda: "STATUS:CANCELLED" in event_data() and event_data().count("BEGIN:VALARM") == 2, 55)
        report["checks"]["cancelRemovesAlarm"] = True

        chrome("""const ids=arguments[0], w=Services.wm.getMostRecentWindow("mail:3pane");
          const {cal}=ChromeUtils.importESModule("resource:///modules/calendar/calUtils.sys.mjs");
          w.__plannerGuardResult=[];
          Promise.all(ids.map(id=>cal.manager.getCalendarById("planner-test").getItem(id))).then(async events=>{
            const item=events.find(event=>event && event.status!=="CANCELLED");
            const reject=async (action,newItem)=>{
              try { await w.doTransaction(action,newItem,item.calendar,item,null); return false; }
              catch(error){ return error.result===Cr.NS_ERROR_ABORT; }
            };
            const changed=item.clone(); changed.title="Attempted edit";
            w.__plannerGuardResult.push(await reject("modify",changed));
            w.__plannerGuardResult.push(await reject("delete",item));
          }).catch(e=>{w.__plannerGuardResult=["error",String(e)];});
          return true;""", [[uid.strip() for uid in uid_before]])

        def lock_results():
            from marionette_driver.errors import NoAlertPresentException
            try:
                client.switch_to_alert().dismiss()
            except NoAlertPresentException:
                pass
            return chrome("""const w=Services.wm.getMostRecentWindow("mail:3pane");
              return w.__plannerGuardResult?.length===2 ? w.__plannerGuardResult : false;""")

        locked = wait(lock_results, 20)
        assert locked == [True, True], locked
        assert "Attempted edit" not in event_data()
        report["checks"]["nativeEditAndDeleteProtected"] = True

        saved_filter = planner_dom('return d.getElementById("mode").value;')
        client.delete_session()
        client = None
        tb.terminate()
        tb.wait(10)
        client, tb = start()
        wait(open_planner, 30)
        try:
            wait(lambda: planner_dom(
                'return d.getElementById("mode").value===arguments[0] && d.getElementById("tasks").textContent.includes("Alpha");',
                [saved_filter]), 35)
        except RuntimeError:
            print("REOPEN", planner_dom('return {status:d.getElementById("status")?.textContent,tasks:d.getElementById("tasks")?.textContent};'), flush=True)
            raise
        if args.review_ui:
            planner_dom("""d.querySelector('[data-page="settings"]').click();return true;""")
            wait(lambda: planner_dom("""return d.getElementById("settingsForm").elements.minimum.value==="0.5";""") is True)
            report["checks"]["savedPlanSettingSurvivesThunderbirdRestart"] = True
        after_restart = event_data()
        assert set(re.findall(r"(?m)^UID:(.+)$", after_restart)) == uid_before
        assert after_restart.count("BEGIN:VALARM") == 2
        report["checks"]["restartPreservesEventBindings"] = True
        planner_dom("""d.querySelector('[data-page="history"]').click();return true;""")
        wait(lambda: planner_dom('return d.getElementById("archives")?.textContent.includes("源任务已取消");'))
        report["checks"]["archiveAvailableAfterRestart"] = True
        if args.review_ui:
            capture("04-archive-after-restart")
        if wp:
            wait(lambda: planner_dom('return d.getElementById("archives").textContent.includes("已上传");') is True)
            report["checks"]["archiveUploadedWithPasswordFromThunderbirdLoginManager"] = True
            wp_settings()
            wait(saved_wp)
            assert vault_matches(True)
            report["checks"]["savedWordPressPasswordSurvivesRestartWithoutRefillingInput"] = True
            fill_wp({"clearPassword": True})
            submit_wp()
            wait(lambda: wp_status("已清除密码并停用"))
            assert vault_matches(False)
            assert planner_dom("""const f=d.getElementById("wordpressForm");
              return !f.elements.enabled.checked && !f.elements.password.placeholder;""") is True
            report["checks"]["clearRemovesLoginAndDisablesWordPressUpload"] = True
        if args.check_alarm:
            chrome("""const w=Services.wm.getMostRecentWindow("mail:3pane");
              const alarm=Cc["@mozilla.org/calendar/alarm-service;1"].getService(Ci.calIAlarmService);
              Services.prefs.setBoolPref("calendar.alarms.show",true);
              w.__plannerFired=[];
              w.__plannerAlarmObserver={
                QueryInterface:ChromeUtils.generateQI(["calIAlarmServiceObserver"]),
                onAlarm(item, alarm) {
                  if (item.getProperty("X-ZHOUANDREW-PLANNER-BINDING")) {
                    w.__plannerFired.push({id:item.id, offset:alarm.offset.inSeconds, fired:Date.now()});
                  }
                },
                onRemoveAlarmsByItem(){},onRemoveAlarmsByCalendar(){},onAlarmsLoaded(){}
              };
              alarm.addObserver(w.__plannerAlarmObserver);""")
            local = datetime.now(timezone.utc)
            next_time = (local + timedelta(seconds=80)).replace(second=0, microsecond=0) + timedelta(minutes=1)
            end_time = next_time + timedelta(minutes=20)
            assert next_time.date() == local.date()
            planner_dom("""d.querySelector('[data-page="settings"]').click();
              const f=d.getElementById("settingsForm");
              f.elements.leads.value="1，0";
              d.querySelector('[data-bound="start"]').value=arguments[0];
              d.querySelector('[data-bound="end"]').value=arguments[1];
              f.requestSubmit(); return true;""", [next_time.strftime("%H:%M"), end_time.strftime("%H:%M")])
            expected_date = "DTSTART:" + next_time.strftime("%Y%m%dT%H%M%SZ")
            wait(lambda: expected_date in event_data(), 20)
            request_log = results.with_name("radicale.log")
            requests_before = request_log.read_text().count("REPORT request for")
            time.sleep(5)
            idle_requests = request_log.read_text().count("REPORT request for") - requests_before
            report["idleCalDAVRequestsIn5Seconds"] = idle_requests
            assert idle_requests <= 4, f"Unexpected idle CalDAV traffic: {idle_requests}"
            report["checks"]["idleCalDAVIsQuiescent"] = True
            print("Waiting for both native reminders", flush=True)
            fired = wait(lambda: chrome("""const alarms=Services.wm.getMostRecentWindow("mail:3pane").__plannerFired;
                              return alarms.length >= 2 ? alarms : false;"""),
                         max(20, (next_time - datetime.now(timezone.utc)).total_seconds() + 30))
            assert len(fired) == 2 and fired[0]["id"] == fired[1]["id"]
            assert fired[0]["id"] in {uid.strip() for uid in uid_before}
            assert [alarm["offset"] for alarm in fired] == [-60, 0]
            for alarm in fired:
                expected = next_time.timestamp() + alarm["offset"]
                assert -1 <= alarm["fired"] / 1000 - expected <= 20, alarm
            wait(lambda: chrome("""return [...Services.wm.getEnumerator(null)].some(w=>
              w.location.href==="chrome://calendar/content/calendar-alarm-dialog.xhtml");"""), 10)
            report["checks"]["bothNativeAlarmsFiredForSameEvent"] = True
            report["checks"]["nativeReminderWindowOpened"] = True
            next_path = "/planner/test/planner-next.ics"
            http("PUT", next_path, "\r\n".join([
                "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Planner test//EN", "BEGIN:VTODO",
                "UID:planner-next", f"DTSTAMP:{local:%Y%m%dT%H%M%SZ}", "SUMMARY:Next task",
                "STATUS:NEEDS-ACTION", "X-ZHOUANDREW-PLANNER-ESTIMATE-SECONDS:60",
                "END:VTODO", "END:VCALENDAR", "",
            ]))
            refresh_calendar()
            def scheduled(uid=None, title=None):
                rows = re.findall(r"(?ms)^BEGIN:VEVENT\n(.*?)^END:VEVENT", event_data())
                return next((row for row in rows if (uid is None or f"UID:{uid}\n" in row) and
                             (title is None or f"SUMMARY:{title}\n" in row)), False)

            previous_next = wait(lambda: scheduled(title="Next task"))
            running_uid = fired[0]["id"]
            running_event = scheduled(uid=running_uid)
            assert running_event
            previous_start = re.search(r"(?m)^DTSTART:(.+)$", previous_next).group(1)
            source_path = "/planner/test/planner-alpha.ics"
            source = http("GET", source_path)
            completed = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            source = re.sub(r"(?m)^(?:STATUS|PERCENT-COMPLETE|COMPLETED):[^\r\n]*\r?\n", "", source)
            source = source.replace("END:VTODO",
                                    f"STATUS:COMPLETED\r\nPERCENT-COMPLETE:100\r\nCOMPLETED:{completed}\r\nEND:VTODO")
            http("PUT", source_path, source)
            refresh_calendar()
            assert planner_dom("""d.querySelector('[data-page="history"]').click();return true;""") is True
            wait(lambda: planner_dom("""const history=d.getElementById("archives").textContent;
              return history.includes("源任务已提前完成") && history.includes("实际完成");""") is True)
            assert scheduled(uid=running_uid) == running_event
            def advanced():
                event = scheduled(title="Next task")
                return event and re.search(r"(?m)^DTSTART:(.+)$", event).group(1) < previous_start
            wait(advanced)
            report["checks"]["earlyCompletionReleasesTimeAndPreservesStartedEvent"] = True
    finally:
        if client and __import__("sys").exc_info()[0]:
            try:
                print("Planner status at failure:", planner_dom("""return d.getElementById("status")?.textContent;"""), flush=True)
            except Exception:
                pass
        if client:
            try:
                client.delete_session()
            except Exception:
                pass
        for process in reversed(processes):
            process.terminate()
        for process in reversed(processes):
            try:
                process.wait(5)
            except subprocess.TimeoutExpired:
                process.kill()
        for log in log_files:
            log.close()
        results.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps(report, ensure_ascii=False), flush=True)
