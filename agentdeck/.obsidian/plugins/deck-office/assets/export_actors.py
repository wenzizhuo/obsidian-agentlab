"""Build the office atlas from the five reference sheets with Pillow."""

from __future__ import annotations

import argparse
import json
from math import cos, sin, tau
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage


SHEETS = {
    "codex": ("gpt_pixel_3view_1795697592583.jpg", (80, 709), (547, 556), (282, 675, 1126), (103, 93, 448, 430)),
    "gpt_nerfed": ("gpt_nerfed_pixel_3view_1795697615605.jpg", (53, 723), (533, 562), (272, 687, 1123), (125, 56, 420, 374)),
    "dsh": ("deepseek_chibi_slim_3view_v3_1796054637417.jpg", (80, 740), (490, 520), (261, 676, 1132), (85, 95, 445, 435)),
    "claude": ("claude_3view_1796054413101.jpg", (35, 715), (1, 5), (258, 692, 1135), (75, 45, 455, 415)),
    "gemini": ("gemini_pixel_3view_1795697610747.jpg", (81, 713), (514, 545), (260, 677, 1133), (77, 86, 457, 419)),
}
# 这些点位于已闭合的露底缝隙。贴近底色的发丝和服饰由外轮廓保护。
GAPS = {
    ("codex", "left"): [(807, 525), (817, 341), (782, 348)],
    ("codex", "up"): [(1222, 560), (1016, 559)],
    ("gpt_nerfed", "down"): [(272, 87)],
    ("gemini", "down"): [(58, 417)],
    ("gemini", "up"): [(1316, 422)],
}
DIRECTIONS = ("down", "left", "up")
# 逻辑坐标系保持不变：size/anchor 仍是 48x56 / (24,48)，布局、碰撞和气泡不受影响。
CELL = (48, 56)
ANCHOR = (24, 48)
HEIGHT = 42
# 图集按 4 倍逻辑分辨率导出（单帧 192x224），渲染端按逻辑尺寸绘制。
SCALE = 4
OUTPUT = tuple(size * SCALE for size in CELL)
PORTRAIT = 32
# 角色形变在 6 倍逻辑分辨率下超采样，再降到 4 倍输出，保留干净描边。
SAMPLES = 6
RIG_SIZE = tuple(size * SAMPLES for size in CELL)
CONNECTED = np.ones((3, 3), dtype=bool)


def resize_rgba(image, size, resample=Image.Resampling.LANCZOS):
    """Resize in premultiplied space so transparent edges cannot smear dark fringes."""
    data = np.asarray(image, dtype=np.float32) / 255
    alpha = data[:, :, 3:]
    premultiplied = np.dstack((data[:, :, :3] * alpha, alpha))
    scaled = Image.fromarray(np.rint(premultiplied * 255).astype(np.uint8)).resize(size, resample)
    out = np.asarray(scaled, dtype=np.float32) / 255
    a = out[:, :, 3:]
    np.divide(out[:, :, :3], a, out=out[:, :, :3], where=a > 0)
    out[a[:, :, 0] == 0, :3] = 0
    return Image.fromarray(np.rint(out * 255).astype(np.uint8))


def matte(rgb, backdrop, mask):
    """Remove the locally sampled JPEG background from edge colors."""
    core = ndimage.binary_erosion(mask)
    projected = rgb.astype(np.float32)
    alpha = mask.astype(np.float32)
    edge = mask & ~core
    nearest = ndimage.distance_transform_edt(~core, return_distances=False, return_indices=True)
    foreground = projected[tuple(nearest[:, edge])]
    background = np.broadcast_to(backdrop, rgb.shape)[edge].astype(np.float32)
    normal = foreground - background
    coverage = ((projected[edge] - background) * normal).sum(axis=1) / np.maximum((normal * normal).sum(axis=1), 1)
    alpha[edge] = np.clip(coverage, 0, 1)
    projected[edge] = foreground
    alpha[alpha < .08] = 0
    projected[alpha == 0] = 0
    return Image.fromarray(np.dstack((projected, np.rint(alpha * 255))).astype(np.uint8))


def extract(folder, role):
    filename, (top, bottom), (a, b), anchors, head = SHEETS[role]
    with Image.open(folder / filename) as sheet:
        if sheet.size != (1376, 768) or sheet.getexif().get(274, 1) != 1:
            raise ValueError(f"原图尺寸或方向有变化 {filename}")
        rgb = np.array(sheet.convert("RGB"))
    reference = np.rint(np.median(rgb[:, a:b], axis=1)).astype(np.int16)[:, None, :]
    difference = np.max(np.abs(rgb.astype(np.int16) - reference), axis=2)
    labels, count = ndimage.label(difference[top:bottom] >= 23, CONNECTED)
    sizes = np.bincount(labels.ravel(), minlength=count + 1)
    major = np.argsort(sizes[1:])[-3:] + 1
    boxes = ndimage.find_objects(labels)
    ordered = sorted(major, key=lambda label: boxes[label - 1][1].start)
    for direction, label, foot in zip(DIRECTIONS, ordered, anchors):
        rows, cols = boxes[label - 1]
        x, y = cols.start, top + rows.start
        silhouette = labels[rows, cols] == label
        mask = ndimage.binary_fill_holes(silhouette)
        holes, _ = ndimage.label(mask & ~silhouette)
        for sx, sy in GAPS.get((role, direction), ()):
            if 0 <= sy - y < holes.shape[0] and 0 <= sx - x < holes.shape[1]:
                tag = holes[sy - y, sx - x]
                if tag:
                    mask[holes == tag] = False
        source = rgb[y:top + rows.stop, cols].copy()
        padding = 3
        source = np.pad(source, ((padding, padding), (padding, padding), (0, 0)), mode="edge")
        mask = np.pad(mask, padding)
        ref = reference[y-padding:top+rows.stop+padding]
        cut = matte(source, ref, mask)
        origin = (x - padding, y - padding)
        char_width = cols.stop - x
        char_height = rows.stop - rows.start
        scale = HEIGHT / char_height
        box = (padding, padding, padding + char_width, padding + char_height)
        figure = cut.crop(box)
        width = round(char_width * scale)
        offset = (ANCHOR[0] - round((foot - x) * scale), ANCHOR[1] - HEIGHT)
        frame = Image.new("RGBA", OUTPUT)
        frame.alpha_composite(resize_rgba(figure, (width * SCALE, HEIGHT * SCALE)),
                              tuple(value * SCALE for value in offset))
        rig = Image.new("RGBA", RIG_SIZE)
        rig.alpha_composite(resize_rgba(figure, (width * SAMPLES, HEIGHT * SAMPLES)),
                            tuple(value * SAMPLES for value in offset))
        if direction == "down":
            portrait = cut.crop(tuple(value - origin[i % 2] for i, value in enumerate(head)))
            side = PORTRAIT * SCALE
            fit = min(side / portrait.width, side / portrait.height)
            portrait = resize_rgba(portrait, (max(1, round(portrait.width * fit)),
                                              max(1, round(portrait.height * fit))))
            avatar = Image.new("RGBA", (side, side))
            avatar.alpha_composite(portrait, ((side - portrait.width) // 2, (side - portrait.height) // 2))
        else:
            avatar = None
        yield direction, frame, avatar, rig


def ease(x, start, end):
    t = np.clip((x - start) / (end - start), 0, 1)
    return t * t * (3 - 2 * t)


class ActorRig:
    def __init__(self, image, direction, weak):
        self.profile = direction == "left"
        self.back = direction == "up"
        self.weak = weak
        self.rows, self.cols = np.indices((RIG_SIZE[1], RIG_SIZE[0]), dtype=np.float32)
        self.y = (self.rows + .5) / SAMPLES
        self.x = (self.cols + .5) / SAMPLES - ANCHOR[0]
        self.pixels = np.asarray(image, dtype=np.float32) / 255
        self.pixels[:, :, :3] *= self.pixels[:, :, 3:]

        self.upper = 1 - ease(self.y, 32, 46)
        self.head = 1 - ease(self.y, 24, 33)
        self.shoulders = ease(self.y, 23, 32) * (1 - ease(self.y, 34, 41))
        outer = ease(abs(self.x), 4, 13)
        self.hair = outer * ease(self.y, 20, 33) * (1 - ease(self.y, 36, 44))
        self.hem = outer * ease(self.y, 33, 41) * (1 - ease(self.y, 43, 47))
        self.hands = [np.exp(-((self.x - x) / 4) ** 2 - ((self.y - y) / 4) ** 2)
                      for x, y in ((-6.5, 36), (4.5, 36.5) if self.profile else (7, 36))]
        legs = ease(self.y, 36, 46)
        right = ease(self.x, -2, 2)
        self.feet = (legs * (1 - right), legs * right)

    def draw(self, *, seated=False, body=(0, 0), head=(0, 0), tilt=0, breath=0, hair=0, hem=0,
             hands=((0, 0), (0, 0)), feet=((0, 0), (0, 0))):
        # Deform overlapping body regions at higher resolution, with the foot anchor held steady.
        dx = (body[0] * self.upper + (head[0] + tilt * (self.y - 28)) * self.head
              + breath * self.shoulders * self.x / 10 + hair * self.hair + hem * self.hem)
        dy = body[1] * self.upper + (head[1] - tilt * self.x) * self.head - breath * self.shoulders
        if seated:
            knees = ease(self.y, 35, 44)
            dx += knees * (-.9 if self.profile else .055 * self.x)
            dy += 2.4 - 6.2 * ease(self.y, 26, 46)
        for regions, offsets in ((self.hands, hands), (self.feet, feet)):
            for region, (x, y) in zip(regions, offsets):
                dx += x * region
                dy += y * region

        coords = (self.rows - dy * SAMPLES, self.cols - dx * SAMPLES)
        sampled = np.stack([ndimage.map_coordinates(channel, coords, order=1, prefilter=False)
                            for channel in self.pixels.transpose(2, 0, 1)], axis=2)
        # Interpolate premultiplied color so the warp cannot pick up any background fringe.
        alpha = sampled[:, :, 3:]
        np.divide(sampled[:, :, :3], alpha, out=sampled[:, :, :3], where=alpha > 0)
        high = Image.fromarray(np.rint(sampled * 255).astype(np.uint8))
        out = np.array(resize_rgba(high, OUTPUT))
        out[out[:, :, 3] < 8] = 0
        return Image.fromarray(out)

    def idle(self, i):
        phase = tau * i / 4
        breath, weight = cos(phase), sin(phase)
        return self.draw(body=(.40 * weight, -.35 * breath),
                         head=(.32 * weight, .30 if self.weak else 0),
                         tilt=.012 * weight, breath=.34 * breath, hair=.55 * sin(phase - .65))

    def walk(self, i):
        phase = tau * i / 6
        reach, lift = cos(phase), sin(phase)
        step = (1.9 if self.profile else .60) * reach
        depth = (0 if self.profile else (-.82 if self.back else .82)) * reach
        swing = (1.30 if self.profile else .65) * reach
        return self.draw(body=(.44 * reach, -.72 * lift ** 2), head=(.15 * lift, .25 if self.weak else 0),
                         tilt=.012 * reach, hair=.64 * sin(phase - .48), hem=.81 * sin(phase - .68),
                         hands=((-swing, -.46 * reach), (swing, .46 * reach)),
                         feet=((step, depth - 1.28 * max(lift, 0)),
                               (-step, -depth - 1.28 * max(-lift, 0))))

    def sit(self, i):
        # Neutral, left tap, right tap, then a glance up from the keyboard.
        lean = (0, -.38, .45, .58)[i]
        pitch = (0, .40, .56, -.85)[i]
        reach = -1 if self.profile else 1
        hands = (((0, 0), (0, 0)), ((.8 * reach, -1.4), (0, .22)),
                 ((0, .22), (-.75, -1.45)), ((-.22, .30), (.27, .38)))[i]
        return self.draw(seated=True, body=(lean, .24 * pitch), head=(.5 * lean, pitch),
                         tilt=.016 * lean, breath=-.25 * pitch, hair=.4 * lean, hands=hands)

    def talk(self, i):
        # Lift a hand to speak, accent the phrase with a nod, then lower it.
        reach, accent = (0, .66, 1, .48)[i], (0, -.40, .92, .45)[i]
        if self.weak:
            accent = .55 + .60 * (0, .28, -.24, 1.08)[i]
        toward = -1 if self.profile else 1
        return self.draw(seated=True, body=(toward * .50 * reach, .24 * accent),
                         head=(toward * .38 * reach, accent), tilt=.024 * reach * toward,
                         hair=toward * .42 * reach, hands=((-1.22 * reach, -2.25 * reach),
                                                           (.66 * reach, -.63 * reach)))


def build(downloads, target, qa=None):
    frames = []
    variants = {}

    def add(img):
        i = len(frames)
        frames.append(img)
        return [(i % 12) * OUTPUT[0], (i // 12) * OUTPUT[1], *img.size]

    for role in SHEETS:
        manifest = variants[role] = {"directions": {}}
        for direction, frame, avatar, source in extract(downloads, role):
            rig = ActorRig(source, direction, weak=role == "gpt_nerfed")
            manifest["directions"][direction] = {
                "stand": add(frame),
                "idle": [add(rig.idle(i)) for i in range(4)],
                "walk": [add(rig.walk(i)) for i in range(6)],
                "sit": [add(rig.sit(i)) for i in range(4)],
                "talk": [add(rig.talk(i)) for i in range(4)],
            }
            if avatar is not None:
                manifest["avatar"] = add(avatar)

    atlas = Image.new("RGBA", (OUTPUT[0] * 12, OUTPUT[1] * ((len(frames) + 11) // 12)))
    for i, frame in enumerate(frames):
        atlas.paste(frame, ((i % 12) * OUTPUT[0], (i // 12) * OUTPUT[1]))
    target.mkdir(parents=True, exist_ok=True)
    atlas.save(target / "actors.png", optimize=True)
    (target / "actors.json").write_text(
        json.dumps({"size": CELL, "anchor": ANCHOR, "scale": SCALE, "variants": variants},
                   separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    if qa is not None:
        qa.mkdir(parents=True, exist_ok=True)
        for name, color in {"light": "#f8f6ec", "dark": "#222938", "color": "#588983"}.items():
            view = Image.new("RGB", atlas.size, color)
            view.paste(atlas, mask=atlas.getchannel("A"))
            view.save(qa / f"atlas-{name}.png", optimize=True)
    print(f"{len(frames)} frames, RGBA {atlas.width} x {atlas.height}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--downloads", type=Path, default=Path.home() / "Downloads")
    parser.add_argument("--target", type=Path, default=Path(__file__).resolve().parent)
    parser.add_argument("--qa", type=Path)
    args = parser.parse_args()
    build(args.downloads, args.target, args.qa)
