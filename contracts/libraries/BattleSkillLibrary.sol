// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Skill} from "../globals/misc.sol";

library BattleSkillLibrary {
  error EmptySkills();
  error InvalidSkill(Skill skill);
  error DuplicateSkill(Skill skill);

  function validate(Skill[] calldata skills) internal pure {
    require(skills.length != 0, EmptySkills());
    uint256 seen;
    for (uint256 i; i < skills.length; ++i) {
      Skill skill = skills[i];
      require(
        (skill >= Skill.MELEE && skill <= Skill.HEALTH) || (skill >= Skill.MINING && skill <= Skill.FORGING),
        InvalidSkill(skill)
      );
      uint256 bit = uint256(1) << uint8(skill);
      require((seen & bit) == 0, DuplicateSkill(skill));
      seen |= bit;
    }
  }
}
