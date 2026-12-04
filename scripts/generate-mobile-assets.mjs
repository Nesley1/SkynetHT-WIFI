import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const root = process.cwd();
const assets = path.join(root, "assets");
await fs.mkdir(assets, { recursive: true });

const iconSvg = await fs.readFile(path.join(assets, "icon.svg"), "utf8");
await sharp(Buffer.from(iconSvg)).resize(1024, 1024).png().toFile(path.join(assets, "icon.png"));
const foregroundSvg = iconSvg.replace(/<rect width="1024" height="1024" rx="230" fill="url\\(#bg\\)"\\/>/, "");
await sharp(Buffer.from(foregroundSvg)).resize(1024, 1024).png().toFile(path.join(assets, "icon-foreground.png"));
await sharp({ create: { width: 1024, height: 1024, channels: 3, background: "#071a2b" } }).png().toFile(path.join(assets, "icon-background.png"));
await sharp(Buffer.from(iconSvg)).resize(1024, 1024).png().toFile(path.join(assets, "icon-only.png"));

const brand = await fs.readFile(path.join(root, "public", "brand-skynet-wifi.svg"), "utf8");
const inner = brand.replace(/^.*?<svg[^>]*>/s, "").replace(/<\/svg>\s*$/s, "");
const splashSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="2732" height="2732" viewBox="0 0 2732 2732"><rect width="2732" height="2732" fill="#ffffff"/><g transform="translate(416 1186) scale(1.624)">${inner}</g></svg>`;
await sharp(Buffer.from(splashSvg)).png().toFile(path.join(assets, "splash.png"));
const darkSplashSvg = splashSvg.replace('fill="#ffffff"', 'fill="#071a2b"').replace(/#07152f/g, "#ffffff");
await sharp(Buffer.from(darkSplashSvg)).png().toFile(path.join(assets, "splash-dark.png"));
console.log("Generated branded Android/iOS icons and splash screens.");
