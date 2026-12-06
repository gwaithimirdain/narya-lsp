{` Higher observational type theory, Narya's default: an identification of types gives
   transport and lifting in both directions, and glue makes one out of a bisimulation.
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

{` glue: a correspondence that is a bisimulation gives an identification of types, and
   transport along it computes to what the bisimulation says. `}

axiom A : Type

axiom B : Type

axiom R : A → B → Type

axiom Rb : isBisim A B R

synth glue A B R Rb

axiom a : A

def glue.trr : Id B (glue A B R Rb .trr a) (Rb .trr a) ≔ refl _

axiom b : B

def glue.trl : Id A (glue A B R Rb .trl b) (Rb .trl b) ≔ refl _

{` Transport belongs to identifications of types, not to types: an error. `}

synth A₀ .trr.1
