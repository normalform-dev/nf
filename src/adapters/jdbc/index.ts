// A type: jdbc source: any database, through the JDBC driver jar the person names and nf-jdbc-bridge. It is the
// mapepire adapter (../mapepire) with the generic profile in ./profile.ts, which learns the dialect from the
// driver's DatabaseMetaData. The source is experimental and level 1: see ./profile.ts for why.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "../../runtime/errors.js";
import { startMapepire } from "../mapepire/client.js";
import {
  type MapepireAdapter,
  mapepireDir,
  openMapepire,
} from "../mapepire/index.js";
import { jdbc } from "./profile.js";

export interface JdbcConfig {
  name: string;
  /** The driver's JDBC URL, such as jdbc:mysql://127.0.0.1:3306/shop. */
  url: string;
  user?: string;
  password?: string;
  /** The driver's jar, or several jars when the driver needs more than one. */
  driver: string[];
  /** The driver class to load, only for an old driver that does not register itself. */
  driverClass?: string;
  /** nf-jdbc-bridge's jar. Default: mapepire-server.jar in $NF_MAPEPIRE_DIR, else in .nf/mapepire in nf's folder. */
  jar?: string;
  java?: string;
  statementTimeoutMs?: number;
}

export async function connectJdbc(cfg: JdbcConfig): Promise<MapepireAdapter> {
  const jar = cfg.jar || join(mapepireDir(), "mapepire-server.jar");
  for (const [field, path] of [
    ["jar", jar],
    ...cfg.driver.map((d) => ["driver", d] as const),
  ] as const) {
    if (!existsSync(path))
      throw new UsageError(
        field === "jar"
          ? `sources.${cfg.name}.jar: ${path} does not exist. Build nf-jdbc-bridge with scripts/build-mapepire.sh in a clone of the nf repository, and then set NF_MAPEPIRE_DIR, or jar in nf.yaml, to where it wrote it`
          : `sources.${cfg.name}.driver: ${path} does not exist. Download your database's JDBC driver jar and point driver at it`,
        "BAD_CONFIG",
      );
  }
  return openMapepire(
    {
      name: cfg.name,
      engine: "jdbc",
      url: cfg.url,
      ...(cfg.user !== undefined ? { user: cfg.user } : {}),
      ...(cfg.password !== undefined ? { password: cfg.password } : {}),
      ...(cfg.statementTimeoutMs !== undefined
        ? { statementTimeoutMs: cfg.statementTimeoutMs }
        : {}),
    },
    jdbc,
    (_role, connect) =>
      startMapepire(
        {
          jar,
          drivers: cfg.driver,
          // The JVM writes a timestamp with a zone in its own time zone; in UTC the adapter writes it with Z.
          jvmArgs: ["-Duser.timezone=UTC"],
          ...(cfg.java ? { java: cfg.java } : {}),
        },
        {
          ...connect,
          ...(cfg.driverClass ? { driver: cfg.driverClass } : {}),
        },
      ),
  );
}
