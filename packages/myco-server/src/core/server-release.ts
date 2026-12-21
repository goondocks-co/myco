import { version } from '../../../../package.json';
import { servingRelease } from '@goondocks/myco-shared/server-update';

export const SERVER_RELEASE = servingRelease(version);
