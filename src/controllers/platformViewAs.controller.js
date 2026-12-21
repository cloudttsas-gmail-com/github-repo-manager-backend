import { viewAsProject } from '../services/viewAs.service.js';

/** GET /?companyId=: the business of a project and who the superadmin can pick in it for «Ver como». */
export const getProject = async (req, res, next) => {
  try {
    res.json({ success: true, data: await viewAsProject(req.query.companyId) });
  } catch (error) {
    next(error);
  }
};
