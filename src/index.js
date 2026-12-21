'use strict';

module.exports = {
  ...require('./policy'),
  ...require('./audit'),
  ...require('./mandate'),
  ...require('./registry'),
};
