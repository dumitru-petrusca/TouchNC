import gulp from 'gulp';
import {exec, spawn} from 'child_process';
import uglify from 'gulp-uglify';
import cleanCSS from 'gulp-clean-css';
import removeCode from 'gulp-remove-code';
import merge from 'merge-stream';
import del from 'del';
import gzip from 'gulp-gzip';
import htmlmin from 'gulp-htmlmin';
import size from 'gulp-size';
import {rollup} from 'rollup';
import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import * as sass from 'sass';
import {build} from 'electron-builder';
import fs from 'fs';
import path from 'path';
import {Transform} from 'stream';

function parseArgs() {
  let args = {};
  for (let i = 3; i < process.argv.length; i++) {
    let token = process.argv[i].trim();
    if (!token.startsWith('-')) {
      continue;
    }
    let eq = token.indexOf('=');
    if (eq != -1) {
      args[token.slice(0, eq).replace(/^-+/, '')] = token.slice(eq + 1).trim();
    } else if (i + 1 < process.argv.length) {
      args[token.replace(/^-+/, '')] = process.argv[++i].trim();
    }
  }
  return args;
}

function clean() {
  del(['./index.html.gz', ".tsbuildinfo"]);
  return del(['dist']);
}

// Provides 'virtual:manifold-wasm': the manifold-3d WASM binary as a base64 string, so that the
// bundle is self-contained (fetching a .wasm file does not work from file:// in Electron).
function inlineManifoldWasm() {
  const id = '\0virtual:manifold-wasm';
  return {
    name: 'inline-manifold-wasm',
    resolveId: (source) => source === 'virtual:manifold-wasm' ? id : null,
    load: (source) => source === id
        ? `export default ${JSON.stringify(fs.readFileSync('node_modules/manifold-3d/manifold.wasm').toString('base64'))};`
        : null,
  };
}

function js() {
  return rollup({
    input: ['dist/src/main.js'],
    // 'module' is only imported by manifold-3d when running under Node
    external: ['module'],
    plugins: [
      inlineManifoldWasm(),
      resolve({browser: true}),
      commonjs()
    ],
  }).then(bundle => bundle.write({
    file: 'dist/src/app.js',
    format: 'iife', // Use 'es' if you prefer ES modules
    name: "App",
    sourcemap: true,
    inlineDynamicImports: true,
  }));
}

function min() {
  return merge(
      gulp.src(['dist/src/app.js'])
          .pipe(uglify({mangle: true}))
          .pipe(gulp.dest('./dist/src/')),

      gulp.src('dist/css/style.css')
          .pipe(cleanCSS({debug: true}, function (details) {
          }))
          .pipe(gulp.dest('./dist/css/'))
  );
}

function inlineSmooshedAssets() {
  return new Transform({
    objectMode: true,
    transform(file, _enc, cb) {
      if (!file.isBuffer()) {
        return cb(null, file);
      }
      try {
        const base = file.base;
        const html = file.contents.toString('utf8').replace(
            /<!--\s*smoosh\s*-->([\s\S]*?)<!--\s*endsmoosh\s*-->/g,
            (_block, inner) => inner
                .replace(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/gi,
                    (_m, href) => `<style>${fs.readFileSync(path.join(base, href), 'utf8')}</style>`)
                .replace(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*><\/script>/gi,
                    (_m, src) => `<script>${fs.readFileSync(path.join(base, src), 'utf8')}</script>`));
        file.contents = Buffer.from(html, 'utf8');
        cb(null, file);
      } catch (err) {
        cb(err);
      }
    }
  });
}

function html() {
  return merge(
      gulp.src(['images/**/*.*'])
          .pipe(gulp.dest('dist/images')),
      gulp.src(['index.html'])
          .pipe(removeCode({production: true}))
          .pipe(removeCode({cleanheader: true}))
          .pipe(inlineSmooshedAssets())
          .pipe(htmlmin({collapseWhitespace: true, minifyCSS: true}))
          .pipe(gulp.dest('dist'))
  );
}

function occt(cb) {
  const srcDir = path.join('node_modules', 'occt-import-js', 'dist');
  const dstDir = path.join('dist', 'occt');
  fs.mkdirSync(dstDir, {recursive: true});
  for (const name of ['occt-import-js.js', 'occt-import-js.wasm']) {
    fs.copyFileSync(path.join(srcDir, name), path.join(dstDir, name));
  }
  // the model edit engine (full OpenCascade), loaded only for STEP files with model edits ([R251])
  const editDir = path.join('node_modules', 'replicad-opencascadejs', 'dist');
  for (const name of ['replicad_single.js', 'replicad_single.wasm']) {
    fs.copyFileSync(path.join(editDir, name), path.join(dstDir, name));
  }
  cb();
}

function zip() {
  return gulp.src('dist/index.html')
      .pipe(gzip({gzipOptions: {level: 9}}))
      .pipe(gulp.dest('.'))
      .pipe(size());
}

function ts(cb) {
  exec('npx tsc -b', (err, stdout, stderr) => {
    if (stdout) {
      console.log(stdout);
    }
    if (stderr) {
      console.error(stderr);
    }
    cb(err);
  });
}

// Compiles every SCSS file (partials `_*.scss` are only imported) into one dist/css/style.css. Uses
// sass directly: gulp-concat clones vinyl files with the fs.Stats constructor, which Node deprecates
// (DEP0180).
async function scss() {
  const files = fs.readdirSync('src/scss', {recursive: true})
      .map(String)
      .filter(f => f.endsWith('.scss') && !path.basename(f).startsWith('_'))
      .sort();
  const css = files.map(f => sass.compile(path.join('src/scss', f)).css).join('\n');
  fs.mkdirSync('dist/css', {recursive: true});
  fs.writeFileSync('dist/css/style.css', css);
}

function buildElectron() {
  return build({
    config: {
      directories: {
        output: "release"
      },
      win: {
        target: "nsis"
      },
      mac: {
        target: "dmg"
      },
      linux: {
        target: "AppImage"
      }
    }
  });
}

gulp.task('run-electron', async () => {
  const {default: electronPath} = await import('electron');
  const args = parseArgs();
  let url = args.url;
  const resolution = args.resolution ?? args.size;
  console.log("Server URL: " + url);
  const env = {...process.env, NODE_ENV: 'development'};
  if (url !== undefined) {
    env.SERVER_URL = url;
  }
  delete env.ELECTRON_RUN_AS_NODE;
  const electronArgs = ['.'];
  if (resolution) {
    console.log("Resolution: " + resolution);
    electronArgs.push('--resolution', resolution);
  }
  await new Promise((done, reject) => {
    const electronProcess = spawn(electronPath, electronArgs, {
      stdio: 'inherit',
      windowsHide: false,
      env
    });
    electronProcess.on('error', reject);
    electronProcess.on('close', () => done()); // Exit Gulp task when Electron exits
  });
});

gulp.task('run', gulp.series(ts, js, scss, html, occt, 'run-electron'));
gulp.task('electron',
    gulp.series(clean, ts, js, scss, min, html, occt, buildElectron));

gulp.task('compile', gulp.series(ts, js, scss, html, occt, buildElectron));
gulp.task('package', gulp.series(clean, ts, js, scss, min, html, occt, zip));
