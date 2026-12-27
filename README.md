# Watch Room

A self-hosted web page where everyone watches the same video at the same moment, with chat beside it.

It has two addresses:

- **Admin page (HTTP, port 8080 at first):** setup, people, certificate, settings, security log. Home network only. Never forward this port.
- **The room (HTTPS, port 8443 at first):** what your guests open. This is the port to forward.

## Installing

The server needs Docker on Linux, because the room uses host networking. The first build downloads Node.js, FFmpeg and the shared browser.

**With Docker Compose:**

```sh
git clone https://github.com/MutantGravy/DockerVideoRoom.git
cd DockerVideoRoom
docker compose up -d --build
```

**With Portainer:** choose Stacks > Add stack > Repository, enter `https://github.com/MutantGravy/DockerVideoRoom`
as the repository URL, leave the Compose path as `docker-compose.yml`, and deploy it. No environment variables are needed.
If you would rather build the image yourself, name it `video-streaming-room:latest` and paste `portainer-stack.yaml`
into the web editor instead.

Then:

1. Open `http://<server's IP address>:8080` and finish the setup there soon after starting it. Until then, anyone on your
   home network could do it. If port 8080 was taken, the container's log says which port is used instead.
2. On your router, forward TCP port 443 to the server's HTTPS port (8443, unless you chose another).
   If your guests must use a different outside port, enter it under Room settings so that invite links include it.
3. Point your domain at your home's public IP address, then press **Get certificate** on the admin page.

To update, get the new source, build the image again and redeploy the stack under the same name. Everything in the
`room-data` volume is kept.

## People and passwords

- Add a person on the admin page and send them the invite code or link. It works once and lets them choose
  their own password. You choose how long codes stay valid, from a day to no time limit.
- People can change their own password under **User Settings** in the room. That signs them out on their other devices.
- **Reset password** signs the person out, stops the old password and makes a new invite code.
- New passwords need at least 12 characters. Easily guessed ones, and those containing the username, are refused. Older passwords keep
  working until they are changed or reset.
- Passwords are stored only as scrambled fingerprints, so nobody can look them up, including the admin.
- **Make admin** gives somebody full access: the admin page, the shared browser and all videos. A new admin starts as a normal person with an
  invite code. The admin account from the setup works in the room too.
- **Forgot the admin password?** Open a shell in the container, run `touch /data/reset-admin`, and restart the
  container. That deletes all admin accounts, and the admin page asks you to set one up again. Everything else stays.

## Certificates

- **Let's Encrypt:** enter the domain and press Get certificate. The check runs over port 443, so port 80 isn't needed. It renews by itself,
  as long as outside port 443 leads to the room, even if your guests use another one.
- **Your own:** upload the certificate, private key and chain file together (PEM or DER). A new one is used at once.
- Until there is one, the room uses a temporary certificate and browsers show a warning.

## Security

- Ten wrong passwords or invite codes within an hour ban an address for 1 hour, then 1 day, 1 week and 30 days if it happens again.
  Forty requests for pages that don't exist also lead to a ban.
- Home network addresses are never banned. If your router makes outside visitors look like the router itself, automatic bans can't work;
  the security log shows which addresses the server sees.
- The security log is kept in at most two files of 2 MB.

## Videos and disk space

- FFmpeg reads the upload, so MP4, MKV, MOV, AVI, WMV, WebM, FLV, MPG, TS, M2TS, GIF and others work. H.264 video is only
  repackaged, which is quick. Everything else is converted, and a long film can take a while.
- Videos are stored on the server in the `room-data` volume. The original is deleted after conversion.
- The admin can delete all of them at once with **Clear All**, at the top of the playlist in the room. That also stops uploads,
  downloads and conversions that are still running, and empties the chat for everyone.
- While converting, a video needs about twice its size: about 60 GB free for a 30 GB file. Uploads that wouldn't fit are refused.
- Afterwards the server makes lighter versions (720p and 480p) in the background, for phones and slow connections. Videos can be
  watched meanwhile. Together they add up to about 1.7 GB per hour of video, and they are skipped where the video is already light
  or where the disk is nearly full. Videos from before this feature get theirs after the update.
- An interrupted upload carries on by itself as long as the page stays open, even if the server restarts.
- Embedded audio tracks and subtitles are kept, including Blu-ray and DVD picture subtitles. Styled (ASS) subtitles are shown
  as plain text. Closed captions inside the video picture data (CEA-608) are not read.

## YouTube links

Open **YouTube and updates** on the admin page and download yt-dlp and Deno. Everyone in the room can then paste links to YouTube videos and playlists.

- The server downloads the video and adds it to the playlist. The size limit, the picture size and the disk space check apply here too.
- The videos of a playlist are downloaded one at a time, in order. Private and unavailable ones are skipped, and the person who added
  the playlist, or the admin, can cancel the rest. The admin page sets how many videos one playlist can bring, 50 at first.
- Only YouTube links are accepted, and no personal lists such as Watch later. Live streams can be added once they have ended.
- Subtitles that the uploader added are kept. Automatic captions are not.
- If YouTube asks for a sign-in, upload a `cookies.txt` file on the admin page. Treat that file like a password and use a spare account,
  because YouTube may block accounts that are used for downloading.
- Download only what you are allowed to. YouTube's terms generally don't permit downloading without permission.

## Shared web browser

The **Web Browser** tab shows one browser to everyone in the room, live and with sound. It runs on the server.

- An admin signs in to the room and then starts it on the admin page, so it can't be started from outside the home network, even with the admin's password. That admin has control
  first, can give it to one person or, with **Everyone**, to all who are in the room or join later, and can take it back at any time. The tab the admin picks is shown to everyone.
- **Websites see your home's internet address.** Only give control to people you trust. On the admin page you can list the sites that are allowed;
  pages on all others are then blocked.
- The security log keeps the names of the sites that were opened and who had control, but not whole addresses or what was typed.
  When everyone is in control, it names the person who used the browser last before the site opened.
- **Everyone sees what is on the page.** Don't open anything private that the others shouldn't see. The full web address is shown
  only to the person in control, because it can contain sign-in codes. When everyone is in control, only the admin sees it.
- Each person has their own volume and mute. The sound only plays on the Web Browser tab, and phones may ask for a tap first.
- Sign-ins, cookies and history are kept in memory only. They are gone when the admin closes the browser, a minute after the admin
  leaves, after half an hour without use, or when the server restarts.
- It only reaches public websites over IPv4. The home network, the server itself and the admin page are blocked: the browser's
  container has no network, and the room fetches pages for it after checking every address.
- PDFs open in it, but downloads and uploads don't work. Some sites may refuse it or ask for proof that you aren't a robot.
  YouTube may stop a video there after a while. Add it to the playlist instead.
- Sound takes about 0.4 Mbit/s per person, and only while something can be heard.
- It takes up to about 750 MB of disk space, about 270 MB of memory with a simple page, and more with large sites, up to a limit of 2 GB. When nobody has it open it uses almost nothing.
- Don't want it? Remove the `browser` part from `docker-compose.yml`, and the tab disappears. It isn't in `portainer-stack.yaml`.

## Updates


- **yt-dlp, Deno and FFmpeg:** press Update on the admin page. A download is checked against its published checksum and tried out first, and
  the old version stays if anything is wrong. If YouTube links stop working, update yt-dlp first.
- **The shared browser** (Chromium) gets security fixes often, so update it regularly: it comes from Debian, and a newer
  `node:lts-slim` makes the next build fetch the newest one. See Node.js below.
- **Node.js and Debian** are part of the container. The admin page says when a newer Node.js is out. To get it:
  - In Portainer, open Images and pull `node:lts-slim`. Then open the stack and choose Pull and redeploy.
  - With Docker Compose, run `docker compose build --pull` and then `docker compose up -d`.

## In the room

- Play, pause, moving the position, Previous, Next and playlist picks happen for everyone.
- Volume, full screen, quality, audio track and subtitles are personal.
- The quality follows each person's connection by itself, or can be chosen under the subtitles button. Someone who falls behind
  catches up by playing slightly faster, and only jumps when far behind. The room never waits for them.
- Videos stay in the playlist. The person who added one, or the admin, can remove it, which deletes it from the server.
- When everyone leaves, the video pauses. It carries on when someone returns.
- People see only the chat from after they joined. A reload or a dropout of up to a minute loses nothing.
- The chat is never saved. It is cleared a minute after the last person leaves, and when the server restarts.

## License

The code of this project is under the [MIT License](LICENSE).

It includes hls.js and the Instrument Sans font, and building the images downloads Node.js, npm packages, FFmpeg, Chromium and fonts. These have
their own licenses, listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). The FFmpeg build is under the GPL, version 3 or
later, so read that page before sharing a built image.
