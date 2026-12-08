import { config } from '../config.js';
import { getSystemConfigCached } from '../redis/systemConfig.js';

/** Runtime switches only narrow the deployment's environment-level safety gates. */
export async function isDeveloperApiEnabled() {
  if (!config.developerApiEnabled) return false;
  return (await getSystemConfigCached('developer_api_enabled')) !== '0';
}

export async function isDeveloperApiPublic() {
  if (!await isDeveloperApiEnabled() || !config.developerApiPublic) return false;
  return (await getSystemConfigCached('developer_api_public')) === '1';
}
