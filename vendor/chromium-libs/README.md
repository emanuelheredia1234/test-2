# Libraries for the bundled browser

The app ships its own headless Chromium (the `@sparticuz/chromium` npm package) for machines that have no browser,
such as a published Replit app. That package brings the browser and its NSS security libraries, but NSS also needs
the SQLite shared library, which those machines do not have: without it the browser crashes on its first secure
connection.

- `libsqlite3.so.0`: SQLite 3.34.1, taken unchanged from the Debian 11 package `libsqlite3-0_3.34.1-3_amd64.deb`
  (https://deb.debian.org/debian/pool/main/s/sqlite3/). SQLite is in the public domain. It depends only on the C
  library (glibc 2.29 or newer).
  SHA-256: 0414b07911712975c269b6c757e76692ccccc3aa9c49436c920c64383e985491

The folder is added to the browser's library path by `server/browser/portable.ts`, after the libraries that come
with the browser package. Nothing here is loaded into the Node.js server itself.
