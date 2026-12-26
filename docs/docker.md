# Run Coil on a server

This runs Coil on a Linux server in Docker. The engine keeps your streams going, and you use the same visual
editor in your own browser, through SSH.

It is an alpha, like the desktop app. Long-running stability is not established, so keep a separate path for
anything that matters.

## What you need

- A Linux server on x64 or ARM64, with [Docker Engine](https://docs.docker.com/engine/install/) and the Compose
  plugin. Docker Desktop is not supported: the set-up relies on Linux host networking.
- SSH access to that server.
- CPU for the encoding. Each encoder uses about as much as FFmpeg would for the same job.

## Install

```bash
git clone https://github.com/ramlax13/coil.git
cd coil
```

Create the key that encrypts saved stream keys, and a folder for files Coil reads and writes. The container
runs as user 1000, so that user has to own both:

```bash
openssl rand -base64 32 > coil.key
mkdir -p media/hls media/recordings
sudo chown -R 1000:1000 coil.key media
sudo chmod 600 coil.key
```

Keep a copy of `coil.key` somewhere else. Without it, saved stream keys cannot be read.

```bash
sudo docker compose up --detach --build
```

The first build takes a few minutes. It installs FFmpeg from Ubuntu and a pinned, checksum-verified MediaMTX.

## Open the editor

On your own computer, open a tunnel and leave it running:

```bash
ssh -L 4747:127.0.0.1:4747 you@your-server
```

Use 4747 on both sides: Coil refuses requests that arrive for another port. If the desktop app or `npm run app`
is running on your computer, close it first if the port is taken.

On the server, print the editor's address, then open it in your browser:

```bash
sudo docker compose logs coil | grep "Coil editor" | tail -1
```

The address contains an access token, and anyone who has it and can reach the server's loopback can control your
pipeline. It changes at each start. To keep one address, put a long random value in a file named `.env` next to
`compose.yaml`, for example `COIL_TOKEN=` followed by the output of `openssl rand -hex 32`.

**Do not put the editor on the internet.** There is no login or HTTPS yet. It listens on the server's own
loopback address so that SSH is the only way in.

## Files and folders

Inside Coil, the `media` folder is `/media`. To write HLS, create `media/hls` on the server and enter
`/media/hls` in the block. Folders must exist before you press Start. There is no file chooser in the browser,
so type the path.

## Ports

Coil uses the server's network directly, so nothing has to be published in `compose.yaml`. For an RTMP or SRT
block that other machines connect to, set **Accept connections from** to `lan`. Then open the port in the
server's firewall or cloud security group: TCP for RTMP, UDP for SRT and UDP inputs. The address the block shows
may be the server's private one. Senders on the internet need the public one.

## Restarts

| What happened                         | What Coil does                                                             |
| ------------------------------------- | -------------------------------------------------------------------------- |
| Coil crashed, or the server rebooted  | Starts the pipeline that was running, as last applied                      |
| An output was held or stopped         | Brings back the rest, and leaves that output off                           |
| You pressed **Stop** in the editor    | Stays stopped                                                              |
| You ran `docker compose stop`         | Stays off until you start the container, then brings back the pipeline     |
| The pipeline cannot start (see below) | Starts nothing and says why in the log. It tries again at the next restart |

A pipeline can be refused if a folder, file or key is missing. Docker has to start with the server for a reboot
to work: `sudo systemctl enable docker`.

## Update and remove

```bash
git pull
sudo docker compose up --detach --build
```

This interrupts your streams while the container is replaced. The pipeline and saved keys are in the
`coil-state` volume and are kept.

`sudo docker compose down` removes the container. Adding `--volumes` also deletes the saved pipeline and keys.

## Limits

- Cameras and screen capture are Windows only.
- GPU encoding has not been set up or tested in the container. Use the CPU encoders.
- One Coil per server, because the editor's port is fixed in the image.
- Arial is replaced by Liberation Sans. For another font, put the file in `media` and choose it in the block.
