import { DockerCollector } from "./collect/docker.js";
import { dirSizes } from "./collect/dirs.js";
import { HostCollector } from "./collect/host.js";
import { MediaCollector } from "./collect/media.js";
import type { Sources } from "./collector.js";
import type { Config } from "./config.js";

export function liveSources(c: Config): Sources {
  const host = new HostCollector(c.dataDir);
  const docker = new DockerCollector(c.dockerUrl, c.composeProject);
  const media = new MediaCollector(c.jellyfin, c.sonarr, c.radarr);
  return {
    host: () => host.sample(),
    containers: () => docker.sample(),
    plays: () => media.plays(),
    recentAdds: () => media.recentAdds(),
    requests: () => media.requests(),
    dirSizes: () => dirSizes(c.dataDir),
  };
}
