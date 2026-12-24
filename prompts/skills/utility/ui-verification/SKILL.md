---
name: ui-verification
description: "Checking or reporting done a rendered UI: a dashboard, a mock, or a guide page. Use to verify by numbers first and take screenshots only where the eye is needed."
---

Numbers answer most UI questions at a fraction of an image's tokens: measure first, look last.

**Dashboard and mock**
- When a screen, lens or theme exists, run one Playwright script over every screen × lens × theme and read its JSON, not images:
  - console errors and failed requests;
  - elements whose `scrollWidth` exceeds `clientWidth`, or that leave the viewport;
  - text boxes whose `getBoundingClientRect` overlap;
  - the text of each tab, loaded through its real tab handler, so each tab shows distinct content;
  - `getComputedStyle` for the colors, fonts and spacing the change touched.
- When you changed CSS or a chart, screenshot only the changed region (`locator.screenshot()`), never the full page.
- When a page is stable and has a stored baseline, compare with `toHaveScreenshot` and read pass or fail; open the diff image only on fail.
- Before reporting done, take one full-page screenshot per theme and look at it: aesthetics, chart shape and contrast are judged by eye only.

**Report**
- State each check by command and result, and name any check not run.
- Label each value real (with source) or invented.
