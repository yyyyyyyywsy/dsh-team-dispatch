# 把 render-fixtures.mjs 写出的 HTML 逐个截图。
# 需要 python 版 playwright + 已下载的 chromium。
import glob
import os
import sys

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
SHOTS = os.environ.get('TD_SHOT_DIR') or os.path.join(os.path.dirname(HERE), 'screenshots')


def main():
    files = sorted(glob.glob(os.path.join(SHOTS, "*.html")))
    if not files:
        print("没有 HTML 可截，先跑 node test/render-fixtures.mjs")
        return 1
    made = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for path in files:
            page = browser.new_page(viewport={"width": 900, "height": 900}, device_scale_factor=2)
            page.goto("file:///" + path.replace("\\", "/"))
            page.wait_for_timeout(300)
            out = path[:-5] + ".png"
            page.screenshot(path=out, full_page=True)
            page.close()
            made.append((os.path.basename(out), os.path.getsize(out)))
        browser.close()
    for name, size in made:
        print("  %-26s %8d B" % (name, size))
    return 0


if __name__ == "__main__":
    sys.exit(main())
