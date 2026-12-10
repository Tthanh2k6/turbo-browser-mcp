# README demo GIF

`docs/assets/demo.gif` is made from a real run, not a mock-up.

1. `node scripts/readme-demo/demo.mjs <out>` opens a local test form in headless Chromium, takes a screenshot, runs one `smart_fill_form` call (with `resume.pdf` from this folder) and saves the screenshot, the call and the result.
2. `node scripts/readme-demo/frames.mjs <out>` turns them into four 1100x600 frames.
3. Join the frames:

```bash
cd <out>
printf "file 'frame0.png'\nduration 2.6\nfile 'frame1.png'\nduration 4.2\nfile 'frame2.png'\nduration 4.2\nfile 'frame3.png'\nduration 3.4\nfile 'frame3.png'\n" > list.txt
ffmpeg -y -f concat -safe 0 -i list.txt -vf "fps=10,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=none" -loop 0 demo.gif
```
