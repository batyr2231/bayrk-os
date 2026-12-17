import type { NextConfig } from "next";

const config: NextConfig = {
  transpilePackages: ["@bayrk/shared"],
  serverExternalPackages: [],
  experimental: { serverActions: { bodySizeLimit: "2mb" } },
};

export default config;
