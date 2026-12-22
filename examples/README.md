# Example pipelines

Open [failover-rehearsal.json](failover-rehearsal.json) for a generated main feed, moving standby
and local alarm. Press **Start**, select **Program**, then use **Cut main** and **Restore main**.
The same example is available on an empty canvas. It needs no credentials or external receivers.

Edit the paths (and, for the multistream example, supply secrets) before running.

For a local broadcast test, open [windows-contribution.json](windows-contribution.json). It uses SRT
main, RTMP standby and three loopback receivers. Set `main_key` and `spare_key` and follow the
[staffed rehearsal](../docs/windows-contribution.md#set-up-a-staffed-rehearsal). To have the
test harness supply the senders and receivers, use `npm run demo:contribution` from the project root.

- **file-to-hls.json**: loops a video file through an encoder and writes HLS to a folder. Needs no secrets.
- **one-feed-many-formats.json**: the pipeline in the README's screenshot. A 1080i MPEG-TS feed on UDP port 5000,
  with audio tracks labelled `eng` and `spa`, becomes a 1080p version and a vertical H.265 one, sent to SRT
  receivers, a recording, a UDP feed and an HLS folder. Point the logo and the two folders at your own, and set
  a secret named `receiver_key`.
- **test-signal-with-graphics.json**: colour bars with a title, a clock and loudness control, encoded once and
  written as HLS. Needs no files and no secrets, so it is the quickest way to see a processing chain run.
- **obs-to-twitch-and-youtube.json**: receives OBS over RTMP, encodes once at 1080p60, and sends to two platforms
  plus a local recording.
- **backup-source.json**: two RTMP ingests into a Backup switch, one encoder, one destination. When the main
  encoder drops, the backup goes on air by itself and the destination stays connected. Needs secrets named
  `main_key`, `spare_key` and `twitch_key`.
- **two-languages.json**: a test signal with two audio tracks, encoded once. One RTMP destination gets the first
  track, another gets the second, and a multicast MPEG-TS feed carries both, labelled, on fixed PIDs. Needs
  secrets named `english_key` and `spanish_key`; change the addresses to real ones.

For the multistream example, copy `secrets.example.json` to `secrets.json` (it is gitignored), fill it in, and run:

```bash
npm run engine -- run examples/obs-to-twitch-and-youtube.json --secrets examples/secrets.json
```

The engine prints the server address and stream key format to enter in OBS. The key OBS sends is the
`ingest_key` you chose.

To see the commands a pipeline would run without starting anything:

```bash
npm run engine -- plan examples/obs-to-twitch-and-youtube.json
```
