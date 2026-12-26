---------------------------- MODULE MCStore ----------------------------
\* The model that Store.cfg checks: three chunks, two manifests that share one.
EXTENDS Store

MCParts == [m \in Manifests |-> IF m = "m1" THEN {"c1", "c2"} ELSE {"c2", "c3"}]
=============================================================================
