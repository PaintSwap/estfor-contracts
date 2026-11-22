import {Skill} from "@paintswap/estfor-definitions/types"
import type {AvatarInfo} from "../utils"

const previouslySeededAvatarIds = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10001, 10002, 10003, 10004, 10005, 10006, 10007, 10008, 10009,
]

export const avatarDefinitions: Record<number, AvatarInfo> = {
  1: {
    name: "Kittie Mage",
    description:
      "Kittie Mage is a wise and thoughtful mage, skilled in the Arcane arts. A researcher, she is always eager to learn more about the world of magic.",
    imageURI: "1.jpg",
    startSkills: [Skill.MAGIC, Skill.NONE],
  },
  2: {
    name: "Itchy Lizzy",
    description:
      "Itchy Lizzy is skilled in stealth and deception. She prefers to work alone but will team up with others if it serves her ultimate goal.",
    imageURI: "2.jpg",
    startSkills: [Skill.THIEVING, Skill.NONE],
  },
  3: {
    name: "Polar Ace",
    description:
      "Polar Ace is a resourceful bard who is skilled in music and performance. He is highly charismatic and always knows how to put on a good show.",
    imageURI: "3.jpg",
    startSkills: [Skill.MAGIC, Skill.DEFENCE],
  },
  4: {
    name: "King Lionel",
    description:
      "King Lionel is a powerful warrior who is skilled in swordplay and hand-to-hand combat. A natural leader, he inspires confidence in all those around him.",
    imageURI: "4.jpg",
    startSkills: [Skill.MELEE, Skill.NONE],
  },
  5: {
    name: "Raging Ears",
    description:
      "Raging Ears is a kind wizard skilled in the healing arts. She is a deeply spiritual person who always puts the needs of others before her own.",
    imageURI: "5.jpg",
    startSkills: [Skill.MAGIC, Skill.HEALTH],
  },
  6: {
    name: "Sleepless Piggy",
    description:
      "Sleepless Piggy is a brawny and powerful barbarian who is skilled in hard combat. He is quick to anger and fiercely protective of his friends and allies.",
    imageURI: "6.jpg",
    startSkills: [Skill.MELEE, Skill.DEFENCE],
  },
  7: {
    name: "Wolfgang Companion",
    description:
      "Wolfgang Companion is a fierce ranger, skilled in trapping as well as archery. With a strong sense of justice, she will always defend the weak and innocent.",
    imageURI: "7.jpg",
    startSkills: [Skill.RANGED, Skill.NONE],
  },
  8: {
    name: "Slaying Doggo",
    description:
      "Slaying Doggo is a proud, ambitious warrior who is skilled in close combat and magic. His unshakable sense of duty makes him a powerful ally in battle.",
    imageURI: "8.jpg",
    startSkills: [Skill.MELEE, Skill.MAGIC],
  },
  10001: {
    name: "Archmage Felus",
    description:
      "Archmage Felus has learned many lessons navigating the labyrinthine path of Primdiat magic. Now power is the currency in which she trades, ever digging for magics both ancient and new, always pursuing greatness.",
    imageURI: "10001.jpg",
    startSkills: [Skill.MAGIC, Skill.NONE],
  },
  10002: {
    name: "Invisible Lizard",
    description:
      "Invisible Lizard has made the shadows her home and the whisping breeze her mount, delving deep and climbing high, always unseen. One could no sooner capture the North Wind than contain Invisible Lizard.",
    imageURI: "10002.jpg",
    startSkills: [Skill.THIEVING, Skill.NONE],
  },
  10003: {
    name: "Arctic Bearserker",
    description:
      "Arctic Bearserker  mastered the crafts of storytelling and song while traveling the realms of Estfor. Fortunately, the ruffians of Estfor provide ample fuel to fire the body's forge, and Arctic Bearserker is now something of a Hero himself.",
    imageURI: "10003.jpg",
    startSkills: [Skill.MAGIC, Skill.DEFENCE],
  },
  10004: {
    name: "Leonidas",
    description:
      "Leonidas has gone from a young and bold fighter to a wizened and tough lion. His prowess in the art of leadership matched only by his raw talent in combat, both honed through years of leading adventuring parties.",
    imageURI: "10004.jpg",
    startSkills: [Skill.MELEE, Skill.NONE],
  },
  10005: {
    name: "Mysticor",
    description:
      "Mysticor is a white witch who is to be taken no way but seriously. Though the focus of her craft has been the healing and uplifting of others, life in a hard world will make a bunny hard. Do not cross the healer, unless you want to see her aggressive side.",
    imageURI: "10005.jpg",
    startSkills: [Skill.MAGIC, Skill.HEALTH],
  },
  10006: {
    name: "Chaos",
    description:
      "Chaos is a brute. A true animal among animals. His violence, unmatched by the barbarians he once saw as mentors, is truly without equal. Though few sprout the courage to challenge him, far fewer walk away.",
    imageURI: "10006.jpg",
    startSkills: [Skill.MELEE, Skill.DEFENCE],
  },
  10007: {
    name: "Lunar Ranger",
    description:
      "Though the size of Lunar Ranger is, indeed, daunting, what is truly most dangerous is the unparalleled precision of her aim. A versatile ranger and huntress, she is at home in the forests and wilds of Estfor alongside beast and monster.",
    imageURI: "10007.jpg",
    startSkills: [Skill.RANGED, Skill.NONE],
  },
  10008: {
    name: "Crusader",
    description:
      "Crusader has kept his balance and honor down the devastating road of heroism to become a true beacon of a knight. His courage, fortitude, and commitment are unmatched, and those fortunate enough to be called his friends are rich, indeed.",
    imageURI: "10008.jpg",
    startSkills: [Skill.MELEE, Skill.MAGIC],
  },
  9: {
    name: "Chimp",
    description:
      "Chimpy is curious and quick-witted with a natural sensitivity to magic. Playful by nature but alert to danger, Chimpy thrives near sources of magic, where his latent power quietly grows.",
    imageURI: "9.jpg",
    startSkills: [Skill.ALCHEMY, Skill.FORGING],
  },
  10009: {
    name: "Primordius",
    description:
      "The magic that once stirred quietly now moves with intention. Primordius wields primal power with balance and control.",
    imageURI: "10009.jpg",
    startSkills: [Skill.ALCHEMY, Skill.FORGING],
  },
}

export function getDesiredAvatars(definitions = avatarDefinitions) {
  const knownIds = new Set(previouslySeededAvatarIds)
  const byId = new Map<number, AvatarInfo>()
  for (const [key, info] of Object.entries(definitions)) {
    const id = Number(key)
    if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== key) throw new Error(`Invalid avatar ID: ${key}`)
    knownIds.add(id)
    if (info.name || info.description || info.imageURI || info.startSkills.some((skill) => skill !== Skill.NONE)) {
      byId.set(id, info)
    }
  }
  return {knownIds: [...knownIds], byId}
}

export function getAvatarSeedArgs(definitions = avatarDefinitions): [number[], AvatarInfo[]] {
  const {byId} = getDesiredAvatars(definitions)
  return [[...byId.keys()], [...byId.values()]]
}
