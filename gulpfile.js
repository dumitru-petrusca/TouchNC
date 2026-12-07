import gulp from 'gulp';
import {exec, spawn} from 'child_process';
import concat from 'gulp-concat';
import uglify from 'gulp-uglify';
import cleanCSS from 'gulp-clean-css';
import removeCode from 'gulp-remove-code';
import merge from 'merge-stream';
import del from 'del';
import gzip from 'gulp-gzip';
import htmlmin from 'gulp-htmlmin';
import smoosher from 'gulp-smoosher';
import size from 'gulp-size';
import {rollup} from 'rollup';
import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import gulpSass from 'gulp-sass';
import * as sass from 'sass';
import {build} from 'electron-builder';
import fs from 'fs';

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
    input: ['dist/src/http/socket.js'],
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

function lang() {
  let lang = parseArgs().lang;
  return gulp.src('dist/src/app.js')
      .pipe(removeCode({de_lang_disabled: lang !== 'de'}))
      .pipe(removeCode({en_lang_disabled: lang !== 'en'}))
      .pipe(removeCode({es_lang_disabled: lang !== 'es'}))
      .pipe(removeCode({fr_lang_disabled: lang !== 'fr'}))
      .pipe(removeCode({it_lang_disabled: lang !== 'it'}))
      .pipe(removeCode({ja_lang_disabled: lang !== 'ja'}))
      .pipe(removeCode({hu_lang_disabled: lang !== 'hu'}))
      .pipe(removeCode({pl_lang_disabled: lang !== 'pl'}))
      .pipe(removeCode({ptbr_lang_disabled: lang !== 'ptbr'}))
      .pipe(removeCode({ru_lang_disabled: lang !== 'ru'}))
      .pipe(removeCode({tr_lang_disabled: lang !== 'tr'}))
      .pipe(removeCode({uk_lang_disabled: lang !== 'uk'}))
      .pipe(removeCode({zh_cn_lang_disabled: lang !== 'zh_cn'}))
      .pipe(gulp.dest('./dist/src/'));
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

function html() {
  return merge(
      gulp.src(['images/**/*.*'])
          .pipe(gulp.dest('dist/images')),
      gulp.src(['index.html'])
          .pipe(removeCode({production: true}))
          .pipe(removeCode({cleanheader: true}))
          .pipe(smoosher())
          .pipe(htmlmin({collapseWhitespace: true, minifyCSS: true}))
          .pipe(gulp.dest('dist'))
  );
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

function scss() {
  const sassCompiler = gulpSass(sass);
  return gulp.src('src/scss/**/*.scss')
      .pipe(sassCompiler().on('error', sassCompiler.logError))
      .pipe(gulp.dest('dist/css'))
      .pipe(concat('style.css'))
      .pipe(gulp.dest('./dist/css/'));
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

gulp.task('run', gulp.series(ts, js, scss, lang, html, 'run-electron'));
gulp.task('electron',
    gulp.series(clean, ts, js, scss, lang, min, html, buildElectron));

gulp.task('compile', gulp.series(ts, js, scss, lang, html, buildElectron));
gulp.task('package', gulp.series(clean, ts, js, scss, lang, min, html, zip));
