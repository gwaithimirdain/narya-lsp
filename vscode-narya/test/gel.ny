{` -*- narya-prog-args: ("-proofgeneral" "-parametric") -*- `}

{` Parametricity instead of HOTT: the first line of this file asks for Narya's -parametric
   option, as for ProofGeneral.  It is read when the file's processing starts; after changing
   it, use "Narya: Restart".
   Adapted from Narya's test/black/gel.t/gel.ny. `}

{` With parametricity, Gel can be defined: a record type that is an identification of types. `}

def Gel (A B : Type) (R : A → B → Type) : Id Type A B ≔ sig (
  a .ungel : R a.0 a.1 )

axiom A : Type

axiom B : Type

axiom R : A → B → Type

axiom a : A

axiom b : B

axiom r : R a b

{` A tuple inhabits it, and its field gives the witness back. `}

def g : Gel A B R a b ≔ (ungel ≔ r)

echo g .ungel

{` Its eta-rule: any element is the tuple of its field. `}

axiom M : Gel A B R a b

def eta : Id (Gel A B R a b) M (ungel ≔ M .ungel) ≔ refl M

{` A hole in a Gel type splits into a tuple, like any record. `}

def g' : Gel A B R a b ≔ ?
