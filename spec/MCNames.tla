---------------------------- MODULE MCNames ----------------------------
\* The models that the Names*.cfg files check: every refactor changes the name "f".
EXTENDS Names

MCTarget == [r \in Refactors |-> "f"]
=============================================================================
