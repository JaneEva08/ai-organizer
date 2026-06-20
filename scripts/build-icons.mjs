import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import pngToIco from 'png-to-ico';

const sizes = [16, 24, 32, 48, 64, 128, 256];
const svgPath = 'build/icon.svg';
const outDir = 'build';

async function main() {
  const svgBuffer = await fs.promises.readFile(svgPath);
  const pngPaths = [];

  for (const size of sizes) {
    const pngPath = path.join(outDir, `icon-${size}.png`);
    await sharp(svgBuffer)
      .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toFile(pngPath);
    pngPaths.push(pngPath);
  }

  // Largest PNG as generic icon.png
  const largestPath = pngPaths[pngPaths.length - 1];
  await fs.promises.copyFile(largestPath, path.join(outDir, 'icon.png'));

  // Build multi-resolution .ico for Windows
  const ico = await pngToIco(pngPaths);
  await fs.promises.writeFile(path.join(outDir, 'icon.ico'), ico);

  // Clean up intermediate PNGs
  for (const p of pngPaths.slice(0, -1)) {
    await fs.promises.unlink(p);
  }
  await fs.promises.unlink(largestPath);

  console.log('Generated build/icon.ico and build/icon.png');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
