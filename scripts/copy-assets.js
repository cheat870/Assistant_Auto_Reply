import fs from 'node:fs';
import path from 'node:path';

const src = path.resolve('src/server/dashboard.html');
const destDir = path.resolve('dist/server');
const dest = path.join(destDir, 'dashboard.html');

if (fs.existsSync(src)) {
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(src, dest);
  console.log(`✔ Copied dashboard asset: ${src} -> ${dest}`);
} else {
  console.warn(`⚠ Warning: ${src} not found`);
}

const faceSrcDir = path.resolve('src/assets/owner-face');
const faceDestDir = path.resolve('dist/assets/owner-face');
if (fs.existsSync(faceSrcDir)) {
  fs.mkdirSync(faceDestDir, { recursive: true });
  const files = fs.readdirSync(faceSrcDir).filter(f => /\.(jpe?g|png|webp)$/i.test(f));
  for (const file of files) {
    fs.copyFileSync(path.join(faceSrcDir, file), path.join(faceDestDir, file));
  }
  console.log(`✔ Copied ${files.length} owner face reference photo(s) -> ${faceDestDir}`);
}
