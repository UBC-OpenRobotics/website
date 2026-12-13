import argparse
from pathlib import Path
from PIL import Image, ImageOps

def make_thumb(src: Path, dst: Path, size: int = 512):
    with Image.open(src) as img:
        img = ImageOps.exif_transpose(img)
        # crop to square from the center, then resize with a high-quality filter
        thumb = ImageOps.fit(img, (size, size), Image.LANCZOS)
    # save after the source is closed, so overwriting it in place is safe
    thumb.save(dst, quality=88)

if __name__ == "__main__":
    # parse command-line input
    parser = argparse.ArgumentParser(description="Make a square thumbnail.")
    parser.add_argument("src", type=Path, help="source image")
    parser.add_argument("dst", type=Path, nargs="?", help="output path (default: overwrite src in place)")
    parser.add_argument("--size", type=int, default=512)
    args = parser.parse_args()

    # if no destination file is specified, the source image is replaced
    dst = args.dst or args.src
    dst.parent.mkdir(parents=True, exist_ok=True)

    make_thumb(args.src, dst, args.size)
    print(f"Wrote {dst}")
