import {button} from '../ui/button';
import {Icon, svgIcon} from '../ui/icons';
import {panel} from '../ui/ui';
import {FSFile, toSizeString} from './fs';
import {
  crumbBtnClass, crumbCurrentClass, crumbSepClass, fileIconClass, fileNameClass, fileRowClass,
  fileSizeClass, folderIconClass, rowActionsClass, rowClickableClass, rowMainClass,
} from './fsStyles';

export interface BreadcrumbOptions {
  rootPath: string;
  currentPath: string;
  rootLabel?: string;
  rootTitle?: string;
  trailingSlash?: boolean;
  onNavigate: (target: string) => void;
}

/** Renders clickable path breadcrumbs (root + each path segment) into `container`. */
export function renderBreadcrumbs(container: HTMLElement, opts: BreadcrumbOptions): void {
  const {rootPath, currentPath, trailingSlash, onNavigate} = opts;
  const rel = currentPath.startsWith(rootPath) ? currentPath.slice(rootPath.length) : currentPath;
  const parts = rel.split('/').filter(Boolean);
  const nodes: HTMLElement[] = [];

  const rootBtn = button('', opts.rootLabel ?? (rootPath || '/'), opts.rootTitle ?? 'Go to root folder', () => {
    if (currentPath != rootPath) {
      onNavigate(rootPath);
    }
  }, '', crumbBtnClass);
  if (parts.length == 0) {
    rootBtn.classList.add(crumbCurrentClass.name);
  }
  nodes.push(rootBtn);

  let acc = trailingSlash
      ? (rootPath.endsWith('/') ? rootPath : rootPath + '/')
      : rootPath.replace(/\/$/, '');
  parts.forEach((part, idx) => {
    acc += trailingSlash ? `${part}/` : `/${part}`;
    const target = acc;
    const isLast = idx == parts.length - 1;
    nodes.push(panel('', crumbSepClass, '\u203a'));
    const b = button('', part, target, () => {
      if (!isLast) {
        onNavigate(target);
      }
    }, '', crumbBtnClass);
    if (isLast) {
      b.classList.add(crumbCurrentClass.name);
    }
    nodes.push(b);
  });

  container.replaceChildren(...nodes);
}

export interface FileRowOptions {
  onClick?: () => void;
  actions?: HTMLElement[];
}

/** Builds a file/folder row (icon, name, size or "Folder", optional click target & trailing actions). */
export function renderFileRow(file: Pick<FSFile, 'name' | 'size' | 'isDir'>, opts: FileRowOptions = {}): HTMLElement {
  const icon = svgIcon(file.isDir ? Icon.folder : Icon.file, '22px', '22px', 'currentColor',
      file.isDir ? folderIconClass : fileIconClass);
  const nameEl = panel('', fileNameClass, file.name);
  nameEl.title = file.name;
  const sizeEl = panel('', fileSizeClass, file.isDir ? 'Folder' : toSizeString(file.size));

  // Entire left side (icon + name + size) is a single generous touch target to open/select.
  const main = panel('', opts.onClick ? rowMainClass.plus(rowClickableClass) : rowMainClass, [icon, nameEl, sizeEl]);
  if (opts.onClick) {
    main.onclick = opts.onClick;
  }

  return opts.actions?.length
      ? panel('', fileRowClass, [main, panel('', rowActionsClass, opts.actions)])
      : panel('', fileRowClass, [main]);
}

/** Formats the item count subtitle, e.g. `"1 item"`, `"4 items"`, or `"1 of 26"` when filtered. */
export function formatItemCount(shown: number, total?: number): string {
  if (total != undefined) {
    return `${shown} of ${total}`;
  }
  return `${shown} ${shown == 1 ? 'item' : 'items'}`;
}
