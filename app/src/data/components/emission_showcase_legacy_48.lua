if (Photon2.ReloadComponentFile()) then return end
local COMPONENT = Photon2.LibraryComponent()
local sequence = Photon2.SequenceBuilder.New

-- A showcase written for Emission (not part of the Photon 2 library): the stock Whelen Legacy 48"
-- programmed the way a municipal police department might order it, using the sequence builder's
-- :SetDrift() so the lightheads wander slightly out of step with each other, as free-running
-- flashers on a real bar do.
--
--   MODE1  Rear warning for a traffic stop: slow alternating double flash to the rear only,
--          with the front corners on low steady-burn.
--   MODE2  Code 2: a calm all-round left/right double flash, no white.
--   MODE3  Code 3: a fast split quad flash all round, with the takedowns and alley lights
--          flashing white.

COMPONENT.Author = "Emission"

COMPONENT.Credits = {
	Model = "OfficerFive0",
	Code = "Schmal (component), Emission (showcase pattern)"
}

COMPONENT.Title = [[Whelen Legacy (48") Department Showcase]]
COMPONENT.Category = "Lightbar"
COMPONENT.Base = "photon_whe_legacy_48"

COMPONENT.Segments = {
	Dept = {
		Frames = {
			[1] = "[1] Left",
			[2] = "[2] Right",
			-- Every other lighthead, so both colours show on both sides at once.
			[3] = "[1] @01 @05 @09 @13 @17 [2] @04 @08 @12 @16",
			[4] = "[1] @03 @07 @11 @15 [2] @02 @06 @10 @14 @18",
			[5] = "[1] Left_Rear",
			[6] = "[2] Right_Rear",
		},
		Sequences = {
			-- About 75 double flashes a minute per side.
			["CODE1"] = sequence()
				:Add( 5, 5, 0, 5, 5, 0, 0, 0, 0, 0 )
				:Add( 6, 6, 0, 6, 6, 0, 0, 0, 0, 0 )
				:SetDrift( 4 ),
			["CODE2"] = sequence()
				:Add( 1, 1, 1, 0, 1, 1, 1, 0, 0, 0 )
				:Add( 2, 2, 2, 0, 2, 2, 2, 0, 0, 0 )
				:SetDrift( 3 ),
			["CODE3"] = sequence()
				:Add( 3, 3, 0, 3, 3, 0, 3, 3, 0, 3, 3, 0, 0 )
				:Add( 4, 4, 0, 4, 4, 0, 4, 4, 0, 4, 4, 0, 0 )
				:SetDrift( 2 ),
		}
	},
	Dept_White = {
		Off = "PASS",
		Frames = {
			[1] = "[W] 39 41",
			[2] = "[W] 40 42",
		},
		Sequences = {
			["FLASH"] = sequence()
				:Add( 1, 0, 1, 0, 1, 0, 0, 0 )
				:Add( 2, 0, 2, 0, 2, 0, 0, 0 )
				:SetDrift( 2 ),
		}
	},
	Dept_Cruise = {
		Off = "PASS",
		Frames = {
			[1] = "[1*0.35] @07 [2*0.35] @08",
		},
		Sequences = {
			["ON"] = { 1 },
		}
	},
}

COMPONENT.Inputs = {
	["Emergency.Warning"] = {
		["MODE1"] = { Dept = "CODE1", Dept_Cruise = "ON" },
		["MODE2"] = { Dept = "CODE2" },
		["MODE3"] = { Dept = "CODE3", Dept_White = "FLASH" },
	},
}
