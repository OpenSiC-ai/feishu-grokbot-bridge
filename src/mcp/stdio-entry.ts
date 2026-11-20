console.error(
  "stdio MCP is disabled for pilot: use a single HTTP process (npm start) with RELAY_MCP_HTTP_BEARER. " +
    "Standalone stdio cannot share the durable SQLite capability store."
);
process.exit(1);