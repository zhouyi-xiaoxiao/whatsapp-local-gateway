# Bundled Baileys build

`whiskeysockets-baileys-7.0.0-rc14.patch.1.tgz` is the published npm package `@whiskeysockets/baileys@7.0.0-rc14` (MIT, [upstream](https://github.com/WhiskeySockets/Baileys)) rebuilt with three upstream pull requests applied:

- #2741, “fix: advertise WIN_HYBRID instead of retired WIN32 web sub-platform” (merged upstream)
- #2749, “fix(socket): ack nodes before login” (closed upstream without merge)
- #2765, “fix(socket): rotate the adv secret on companion_reg_refresh and re-render the QR” (open upstream at the time of writing)

`baileys-7.0.0-rc14-backports.patch` is the textual difference between the published rc14 package and the bundled one. It covers compiled JavaScript and type declarations in 9 files, including `package.json`; source maps (`*.map`) are intentionally omitted. Bundled text files use CRLF, so ignore line endings when comparing.

To check the bundle (with network access and npm cache available):

```sh
npm pack @whiskeysockets/baileys@7.0.0-rc14
# unpack the downloaded tarball and the bundled tarball
# then, from the directory containing both unpacked package directories:
diff -ru --strip-trailing-cr -x '*.map' <upstream>/package <bundled>/package
```

The diff should equal `baileys-7.0.0-rc14-backports.patch`. These fixes were needed for reliable QR pairing at the time, and the gateway is tested against exactly this build. Using a newer upstream release is possible in principle by changing `package.json`, but is not verified. The package keeps its MIT licence; its `LICENSE` file is inside the tarball.
