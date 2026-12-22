# Coil for Windows · First preview

Build a video route from blocks. Watch a main feed disappear, see the standby
take over and bring the main feed back. The built-in demo runs on your PC.
You can try it without a camera, an account or a stream key.

This unsigned x64 alpha is for lab evaluation. A switch can include a frozen
picture, silence or a slate. Keep it off the primary transmission path.
A green sender indicates local activity. Confirm delivery at each receiver.

## Before you start

1. Use a Windows x64 test machine. The ZIP includes everything except FFmpeg,
   which Coil can install for you (see below). Node.js is not needed.
2. In the download folder, run `Get-FileHash .\Coil-*-win-x64.zip -Algorithm SHA256`.
   Match the whole hash to the entry in SHA256SUMS.txt from a trusted source.
   The hash checks file integrity. This preview has no publisher signature.
   Follow your organisation’s software policy. Stop if the hash differs or
   Windows policy blocks the app.
3. Choose **Extract All** into a new local folder. Keep the folder together.
   Open **Coil.exe**. Save a copy of any existing pipeline before editing.
   For the first rehearsal, use a fresh Windows test account or an empty canvas.
4. Windows may show "Windows protected your PC", because this preview is unsigned
   and new. If the hash matched and your policy allows it, choose **More info**,
   then **Run anyway**. On Windows 11, Smart App Control can block unsigned apps
   with no such choice. Use another test machine then. Leave the protection on.

## Install FFmpeg

Coil runs FFmpeg to handle video. It needs version 8 or newer.

If Coil finds none, a bar at the top offers **Install FFmpeg**. Press it once.
Coil downloads FFmpeg 9.1 (119 MB) from the gyan.dev builds on GitHub, checks it
against a known SHA-256 and keeps it in its own folder. It needs no administrator
rights and changes nothing for other programs. No restart is needed.

To install it yourself, for example where downloads are managed, run this in
PowerShell, then close Coil and open it again:

    winget install --id Gyan.FFmpeg --exact

Any other build works if ffmpeg.exe and ffprobe.exe are in the same folder on
PATH and it includes libx264, AAC and SRT. Check it in a new PowerShell window
with `ffmpeg -version` and `ffprobe -version`.

## Make your first cut

1. Choose **Load failover demo** on an empty, stopped canvas. Press **Start**.
   Select **Program**. Look for colour bars, both audio meters and a ready
   standby. The demo uses a passive alarm as its only destination.
2. Press **Cut main**. After the two-second loss hold, the selected path
   turns amber. Look for the moving test card and check the meters.
3. Press **Restore main**. Watch the switch wait for four steady seconds
   before the bars return. Press **Stop**. Save a copy to keep experimenting.

## Try your own route

Use test endpoints and temporary keys. Begin with **Preview** to hold
destinations. Check the selected video, audio tracks and standby readiness.
Review every output address and release one destination at a time. Check
picture, sound and timing on another receiver before testing a failure.
An alarm, a live monitor and an on-air return each tell you different things.

The source ZIP includes docs/windows-contribution.md. It explains how to run
the SRT and UDP loss tests, capture measurements and rehearse a rollback.
The switches use timed holds. They do not promise a seamless cut. A live
source with missing audio, a format change or a long keyframe interval can
interrupt delivery. Check captions after any frame-rate conversion.

## Keep your work and report a problem

Stop the pipeline and close Coil before switching builds. Use separate
folders and keep the previous folder and a copy of the pipeline. The
desktop profile normally lives in %LOCALAPPDATA%\coil\desktop. Stream keys
are stored separately from the pipeline and may need re-entry on a new PC.
Keep an independent copy of the credentials in your usual secure store.

Include the version and commit from build.json, the Windows and FFmpeg
versions, source and output types, steps to reproduce and what the receiver
showed. Review any diagnostic export before sharing. Omit keys, passwords,
private URLs, customer recordings and unedited logs.

Coil is distributed under AGPL-3.0-only. See LICENSE, THIRD-PARTY-NOTICES.txt
and the notices beside the bundled components. The matching source archive
is named in build.json. FFmpeg is a separate program under its own licence (GPL
for this build), kept beside it after an install. The project is at https://github.com/ramlax13/coil.
