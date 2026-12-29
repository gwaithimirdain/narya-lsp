{` Higher observational type theory, Narya's default: an identification of types gives
   transport and lifting in both directions, and glue makes one out of a 1-1 correspondence.
   Adapted from Narya's test/black/hott.t/tr.ny and glue.ny. `}

axiom A₀ : Type

axiom A₁ : Type

axiom A₂ : Id Type A₀ A₁

{` Transport to the right and to the left, and the lifts that connect a point to its transport. `}

synth A₂ .trr.1

synth A₂ .trl.1

axiom a₀ : A₀

synth A₂ .trr.1 a₀

synth A₂ .liftr.1 a₀

axiom a₁ : A₁

synth A₂ .trl.1 a₁

synth A₂ .liftl.1 a₁

{` glue: a correspondence that is 1-1 gives an identification of types.  That it is 1-1 is given
   in parts: what each point goes to, how it is related to that, and that both are unique.
   Transport along the identification computes to what these say. `}

axiom A : Type

axiom B : Type

axiom R : A → B → Type

axiom to : A → B

axiom liftto : (a : A) → R a (to a)

axiom uto : (a : A) (b : B) (r : R a b) → Id B b (to a)

axiom uliftto : (a : A) (b : B) (r : R a b) → Id (R a) (uto a b r) r (liftto a)

axiom from : B → A

axiom liftfrom : (b : B) → R (from b) b

axiom ufrom : (a : A) (b : B) (r : R a b) → Id A a (from b)

axiom uliftfrom : (a : A) (b : B) (r : R a b)
  → Id R (ufrom a b r) (refl b) r (liftfrom b)

def G : Id Type A B
  ≔ glue A B R to liftto uto uliftto from liftfrom ufrom uliftfrom

axiom a : A

def glue.trr : Id B (G .trr a) (to a) ≔ refl _

axiom b : B

def glue.trl : Id A (G .trl b) (from b) ≔ refl _

{` Transport belongs to identifications of types, not to types: an error. `}

synth A₀ .trr.1
