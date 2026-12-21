import { symlinkSync } from 'node:fs';
import path from 'node:path';

const NAME_BEFORE_PRISM = 'git-workflow';

export default function afterPack({ appOutDir, electronPlatformName, packager }) {
  if (electronPlatformName !== 'darwin') return;
  const name = packager.appInfo.productFilename;
  const contents = path.join(appOutDir, `${name}.app`, 'Contents');
  const frameworks = path.join(contents, 'Frameworks');
  symlinkSync(name, path.join(contents, 'MacOS', NAME_BEFORE_PRISM));
  symlinkSync(`${name} Helper`, path.join(frameworks, `${name} Helper.app`, 'Contents', 'MacOS', `${NAME_BEFORE_PRISM} Helper`));
  symlinkSync(`${name} Helper.app`, path.join(frameworks, `${NAME_BEFORE_PRISM} Helper.app`));
}
