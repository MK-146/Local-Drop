# website

Download page for the Windows and Android apps, with setup help. Plain HTML and CSS: no build step, no tracking, nothing loaded from other sites.

Open `index.html` in a browser to see it. Any static host works. `.github/workflows/website.yml` publishes it to GitHub Pages (start it by hand in the Actions tab; Pages must be set to "GitHub Actions" in the repository settings first).

The download buttons fetch the installers from the site itself, from `downloads/`: `LocalDrop-Setup.exe`, `LocalDrop.apk` and `SHA256SUMS.txt`. They are not kept in git. The website workflow copies them there from the newest published release, so publish a release first, then run the workflow. After each new release, run it again and update the version number in `index.html`.

Live at https://mk-146.github.io/Local-Drop/. Version 1.0.0 was published by hand from the `gh-pages` branch, which holds this folder plus the installers. Before the first run of the workflow, change the source to "GitHub Actions" in Settings, Pages.

To try the buttons on your own PC, copy a built installer and APK into `downloads/` under those names.

The typeface is Inter, licensed under the SIL Open Font License (`assets/inter-LICENSE.txt`).
