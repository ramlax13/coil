# Security

Coil runs a local server, starts ffmpeg processes and holds stream keys, so security reports are very welcome.

## Reporting a vulnerability

Please do not open a public issue. On this repository's **Security** tab choose **Report a vulnerability**, which
opens a report only the maintainers can see. Say what you did, what happened, and which commit and operating
system you used. Never include a real stream key.

Coil is alpha software. Fixes are made on `main`; older commits are not patched.

## What counts

Especially: a stream key reaching a log, a saved pipeline or the editor page; a web page or another device
controlling the engine or reading the media hub without permission; a pipeline file that makes Coil run something
other than the ffmpeg commands it builds itself.
