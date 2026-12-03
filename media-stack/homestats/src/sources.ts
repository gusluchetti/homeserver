import { DockerCollector } from "./collect/docker.js";
import { dirSizes } from "./collect/dirs.js";
import { books, shareUsage } from "./collect/files.js";
import { HostCollector } from "./collect/host.js";
import { MediaCollector } from "./collect/media.js";
import type { Sources } from "./collector.js";
import type { Config } from "./config.js";
import { join } from "node:path";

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
    files: async (start, end) => ({ books: await books(join(c.dataDir, "media/books"), start, end), share: await shareUsage(c.shareDir) }),
  };
}
