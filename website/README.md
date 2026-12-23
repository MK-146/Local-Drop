# website

Download page for the Windows and Android apps, with setup help. Plain HTML and CSS: no build step, no tracking, nothing loaded from other sites.

Open `index.html` in a browser to see it. Any static host works. `.github/workflows/website.yml` publishes it to GitHub Pages (start it by hand in the Actions tab; Pages must be set to "GitHub Actions" in the repository settings first).

The download buttons point to the newest GitHub release and need these file names, which the release workflow makes: `LocalDrop-Setup.exe`, `localdrop.apk`, `SHA256SUMS.txt`.
