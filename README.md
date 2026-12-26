# Xshtick

A lightweight stick-figure stage visualizer for live X Spaces. It draws the people on stage as little stick figures with their profile pictures for heads, and runs at a smooth 30 frames per second.

When someone talks, a spotlight and a glowing microphone light up, with `(((` and `)))` sound waves coming off the mic. Keep talking and they start waving one arm after 30 seconds, then both arms after a minute.

## Features

- **Live stage:** Hosts, co-hosts, and speakers stand on stage as stick figures with round profile-picture heads. Listeners fill the crowd.
- **Who's talking:** Reads X's own purple equalizer bars (and other talking cues) on each person's tile, so the right figures light up.
- **Talk-time waves:** One arm waves at 30 seconds of talking, both arms at a minute.
- **Background equalizer:** Bars behind the stage follow the Space's audio when the browser lets the extension read it, and fall back to a gentle animation when it can't.
- **Spotlights:** Warm spotlights shine on the stage.
- **Emoji reactions:** 😂 👏 🔥 ❤️ buttons float reactions up from the crowd. They grey out automatically while you're listening anonymously, since X doesn't allow reactions then.
- **Docked window:** The stage opens as a rounded window on the left, so X's Space panel and its controls stay visible and clickable on the right.
- **Demo cast:** If no Space participants can be found, a friendly demo cast (Comet, Pickles, and friends) takes the stage.

## Privacy

Xshtick is **read-only** and asks for **no permissions**. It only looks at the X tab you already have open (`x.com` and `twitter.com`) to see who is in the Space and who is talking. It never posts, reacts, speaks, or clicks anything in a Space for you, and it doesn't send anything anywhere. There are no background scripts, no network requests, and no stored data.

## Install

### Firefox

1. Download this repository (green **Code** button, then **Download ZIP**) and unzip it.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and pick `extension/manifest.json` inside the unzipped folder.
4. Open a Space on [x.com](https://x.com) and click the **🎭 Xshtick** button in the bottom-left corner.

Temporary add-ons are removed when Firefox closes, so load it again next time.

### Chrome, Edge, or Brave

1. Download this repository (green **Code** button, then **Download ZIP**) and unzip it.
2. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and choose the `extension` folder.
5. Open a Space on [x.com](https://x.com) and click the **🎭 Xshtick** button in the bottom-left corner.

## Controls

- **🎭 Xshtick** (bottom-left): opens the stage.
- **Emoji buttons:** send reactions up from the crowd.
- **▼ Hide** or **H**: hides the bottom bar. **🎛 Controls** brings it back.
- **✕ Close** or **Esc**: closes the stage.
- Click a stick figure on stage to preview it talking.

`index.html` is a standalone preview of the stage that runs without X.

## License

[CC0 1.0 Universal](LICENSE). Public domain. Use it however you like.
