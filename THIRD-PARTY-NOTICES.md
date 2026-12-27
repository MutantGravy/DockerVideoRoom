# Third-party notices

The code of this project is under the [MIT License](LICENSE). The parts below belong to others and keep their own licenses.

## Included in this repository

| Part | File | License | Text |
| --- | --- | --- | --- |
| hls.js 1.7.5, with the code built into it | `public/hls.js` | Apache-2.0, with parts under MIT, BSD and similar | [public/hls-LICENSE.txt](public/hls-LICENSE.txt) |
| Instrument Sans | `public/font.woff2` | SIL Open Font License 1.1 | [public/font-LICENSE.txt](public/font-LICENSE.txt) |

A running room also serves both license texts, at `/hls-LICENSE.txt` and `/font-LICENSE.txt`.

## Downloaded when the image is built

These are not in the repository. The built image contains them.

### FFmpeg

`ffmpeg` and `ffprobe` come from the image `mwader/static-ffmpeg:9.1-1` ([build files](https://github.com/wader/static-ffmpeg)).
This build is under the **GNU General Public License, version 3 or later**. It includes libraries under the GPL, such as
x264 and x265, and many others under their own licenses. The room starts these programs as separate processes and
doesn't link to them, so the room's own code stays under the MIT License.

**If you share a built image,** for example on Docker Hub, you are distributing FFmpeg too. The GPL then requires you to
pass on its license and make the matching source code available, including that of the libraries in it. Sharing only this repository
doesn't involve that. The license text is in the image at `/usr/share/common-licenses/GPL-3`, and `ffmpeg -L` and
`ffmpeg -buildconf` show the license and what the build contains.

H.264, H.265, AAC and other formats may also be covered by patents in some countries, separately from these licenses.

### Node.js and Debian

The base image is `node:lts-slim`. Node.js is under the MIT License, with other licenses for the parts it includes:
see `/usr/local/LICENSE` in the image. Debian packages have theirs in `/usr/share/doc/*/copyright`.

### Chromium, for the shared web browser

The second image, `video-streaming-room-browser`, is based on `chromedp/headless-shell:stable`
([build files](https://github.com/chromedp/docker-headless-shell), MIT License). It contains Chromium's headless shell, which is under
the BSD 3-Clause License, with parts under other open source licenses such as the LGPL, MIT, Apache-2.0 and MPL. Chromium lists them all
on its page `chrome://credits`, and the source code is at <https://source.chromium.org>. The room starts it as a separate program and only exchanges messages with it. If you share
a built image, pass on those licenses with it. The image also contains Node.js and Debian packages, as described above.

These fonts are added, all under the SIL Open Font License 1.1: Arimo, Cousine, Tinos and Noto Color Emoji, from the npm packages
`@expo-google-fonts/*` (the packages themselves are MIT). Their texts are in the image at `/usr/share/doc/room-fonts`.

### npm packages

Each package keeps its license in its own folder under `/app/node_modules` in the image. node-forge offers a choice of
licenses and is used here under BSD-3-Clause.

| Package | Version | License |
| --- | --- | --- |
| @peculiar/asn1-cms | 2.11.1 | MIT |
| @peculiar/asn1-csr | 2.11.1 | MIT |
| @peculiar/asn1-ecc | 2.11.1 | MIT |
| @peculiar/asn1-pfx | 2.11.1 | MIT |
| @peculiar/asn1-pkcs8 | 2.11.1 | MIT |
| @peculiar/asn1-pkcs9 | 2.11.1 | MIT |
| @peculiar/asn1-rsa | 2.11.1 | MIT |
| @peculiar/asn1-schema | 2.11.1 | MIT |
| @peculiar/asn1-x509 | 2.11.1 | MIT |
| @peculiar/asn1-x509-attr | 2.11.1 | MIT |
| @peculiar/utils | 2.0.3 | MIT |
| @peculiar/x509 | 1.14.3 | MIT |
| acme-client | 5.4.0 | MIT |
| agent-base | 6.0.2 | MIT |
| asn1js | 3.1.0 | BSD-3-Clause |
| asynckit | 0.4.0 | MIT |
| axios | 1.23.0 | MIT |
| call-bind-apply-helpers | 1.0.2 | MIT |
| combined-stream | 1.0.8 | MIT |
| debug | 4.4.3 | MIT |
| delayed-stream | 1.0.0 | MIT |
| dunder-proto | 1.0.1 | MIT |
| es-define-property | 1.0.1 | MIT |
| es-errors | 1.3.0 | MIT |
| es-object-atoms | 1.1.2 | MIT |
| es-set-tostringtag | 2.1.0 | MIT |
| follow-redirects | 1.16.3 | MIT |
| form-data | 4.0.7 | MIT |
| function-bind | 1.1.2 | MIT |
| get-intrinsic | 1.3.0 | MIT |
| get-proto | 1.0.1 | MIT |
| gopd | 1.2.0 | MIT |
| has-symbols | 1.1.0 | MIT |
| has-tostringtag | 1.0.2 | MIT |
| hasown | 2.0.4 | MIT |
| https-proxy-agent | 5.0.1 | MIT |
| math-intrinsics | 1.1.0 | MIT |
| mime-db | 1.52.0 | MIT |
| mime-types | 2.1.35 | MIT |
| ms | 2.1.3 | MIT |
| node-forge | 1.4.5 | (BSD-3-Clause OR GPL-2.0) |
| pvtsutils | 1.3.6 | MIT |
| pvutils | 1.2.0 | MIT |
| reflect-metadata | 0.2.2 | Apache-2.0 |
| tslib | 1.14.1 | 0BSD |
| tslib | 2.9.1 | 0BSD |
| tsyringe | 4.10.0 | MIT |
| ws | 8.23.4 | MIT |
| zxcvbn | 4.4.2 | MIT |

## Downloaded by the admin, if they choose to

These are neither in the repository nor in the image. The admin page downloads them to the server from where their makers publish them, and the
room starts them as separate programs.

- **yt-dlp:** the code is in the public domain (Unlicense). The ready-made Linux program that is downloaded includes parts under other licenses
  and is, as a whole, under the GNU General Public License, version 3 or later. See <https://github.com/yt-dlp/yt-dlp>.
- **Deno:** MIT License, with other licenses for the parts it includes. See <https://github.com/denoland/deno>.
- **Newer versions of FFmpeg:** the same build as above, under the same license.
