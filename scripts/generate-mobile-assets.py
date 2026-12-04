from pathlib import Path
import cairosvg
from PIL import Image
root = Path(__file__).resolve().parents[1]
assets = root / "assets"
assets.mkdir(exist_ok=True)
icon = (assets / "icon.svg").read_text()
cairosvg.svg2png(bytestring=icon.encode(), write_to=str(assets / "icon-only.png"), output_width=1024, output_height=1024)
foreground = icon.replace('<rect width="1024" height="1024" rx="220" fill="#071a2b"/>', '')
cairosvg.svg2png(bytestring=foreground.encode(), write_to=str(assets / "icon-foreground.png"), output_width=1024, output_height=1024)
Image.new("RGB", (1024, 1024), (7, 26, 43)).save(assets / "icon-background.png")
brand = (root / "public" / "brand-skynet-wifi.svg").read_text()
brand = brand.replace('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1170 360" role="img" aria-labelledby="title desc">', '<g transform="translate(416 1186) scale(1.624)">')
brand = brand.replace('</svg>', '</g>')
splash = '<svg xmlns="http://www.w3.org/2000/svg" width="2732" height="2732" viewBox="0 0 2732 2732"><rect width="2732" height="2732" fill="#ffffff"/>' + brand + '</svg>'
cairosvg.svg2png(bytestring=splash.encode(), write_to=str(assets / "splash.png"), output_width=2732, output_height=2732)
cairosvg.svg2png(bytestring=splash.encode(), write_to=str(assets / "splash-dark.png"), output_width=2732, output_height=2732)
