# Registry owns service bindings

Native and Cordis plugins share the Registry for service values, provider identity, and binding lifetime. The Cordis facade applies context access rules and presents service values to plugins. Consolidating binding ownership keeps rejected registrations invisible to every reader and ties cleanup to the registration that created it.
