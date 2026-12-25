import { SlashCommandBuilder, type RESTPostAPIApplicationCommandsJSONBody } from 'discord.js';
import { LANGUAGES, type Messages } from './i18n/index.js';

/** Slash commands in server language: names and keys are shared, descriptions and labels differ. */
export function commandDefinitions(m: Messages): RESTPostAPIApplicationCommandsJSONBody[] {
  const c = m.commands;
  return [
    new SlashCommandBuilder()
      .setName('hive')
      .setDescription(c.hive)
      .addSubcommand((s) =>
        s
          .setName('invite')
          .setDescription(c.invite)
          .addUserOption((o) => o.setName('user').setDescription(c.user).setRequired(true))
          .addStringOption((o) =>
            o
              .setName('role')
              .setDescription(c.role)
              .addChoices(
                { name: c.operator, value: 'operator' },
                { name: c.reader, value: 'reader' },
              ),
          ),
      )
      .addSubcommand((s) =>
        s
          .setName('revoke')
          .setDescription(c.revoke)
          .addUserOption((o) => o.setName('user').setDescription(c.user).setRequired(true)),
      )
      .addSubcommand((s) => s.setName('agents').setDescription(c.agents))
      .addSubcommandGroup((g) =>
        g
          .setName('project')
          .setDescription(c.projects)
          .addSubcommand((s) =>
            s
              .setName('create')
              .setDescription(c.create)
              .addStringOption((o) =>
                o.setName('name').setDescription(c.createName).setRequired(true),
              ),
          )
          .addSubcommand((s) =>
            s
              .setName('delete')
              .setDescription(c.delete)
              .addStringOption((o) =>
                o.setName('name').setDescription(c.deleteName).setRequired(true),
              ),
          )
          .addSubcommand((s) => s.setName('list').setDescription(c.list)),
      )
      .addSubcommand((s) =>
        s
          .setName('lead')
          .setDescription(c.lead)
          .addStringOption((o) => o.setName('agent').setDescription(c.leadAgent)),
      )
      .toJSON(),
    new SlashCommandBuilder()
      .setName('setup')
      .setDescription(c.setup)
      .addStringOption((o) => o.setName('project').setDescription(c.setupProject).setRequired(true))
      .toJSON(),
    new SlashCommandBuilder()
      .setName('peek')
      .setDescription(c.peek)
      .addStringOption((o) => o.setName('agent').setDescription(c.peekAgent).setRequired(true))
      .toJSON(),
    new SlashCommandBuilder()
      .setName('stop')
      .setDescription(c.stop)
      .addStringOption((o) => o.setName('agent').setDescription(c.stopAgent))
      .toJSON(),
    new SlashCommandBuilder()
      .setName('language')
      .setDescription(c.language)
      .addStringOption((o) =>
        o
          .setName('language')
          .setDescription(c.languageOption)
          .setRequired(true)
          .addChoices(...LANGUAGES.map((value) => ({ name: c.languageNames[value], value }))),
      )
      .toJSON(),
  ];
}
