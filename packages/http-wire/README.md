# @stll/http-wire

Stella’s browser and API share the request encoder, input schemas and wire
metadata in the package root. Importing the browser entry does not initialize
the server or read application configuration.

- `./fields` preserves repeated query and multipart keys in arrival order.
- `./routes` indexes method and path pairs and composes middleware.
- `./status` carries a typed status and the corresponding response body.
- `./route-types` maps a selected route table to the browser’s segment tree.

The application owns authorization, deployment rules, telemetry and listener
configuration. Select browser-visible entries before computing the route tree.

## License

Apache-2.0
